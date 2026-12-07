// Shared canvas image pipeline: caps upload sizes for general/reference
// uploads, pre-bakes lithophane heightmaps (white-flattened, grayscale,
// contrast-stretched, ≤ 300 px long side), and builds server-safe derived
// filenames. Pure browser DOM/canvas code — zero React imports.

interface TargetDimensions {
  width: number;
  height: number;
}

interface DecodedSource {
  drawable: CanvasImageSource;
  width: number;
  height: number;
  ownedBitmap: ImageBitmap | null;
}

// Matches server/controllers/imageController.ts validateFilename, which
// rejects any trimmed filename over 255 UTF-16 code units.
const MAX_FILENAME_LENGTH = 255;
const RASTER_IMAGE_MIME_TYPES = new Set<string>(['image/png', 'image/jpeg', 'image/webp']);
const RASTER_IMAGE_EXTENSIONS = new Set<string>(['.png', '.jpg', '.jpeg', '.webp']);

function assertMaxLongSide(maxLongSide: number): void {
  if (!Number.isInteger(maxLongSide) || maxLongSide < 1) {
    throw new Error('maxLongSide must be a positive integer');
  }
}

function extractContrastStretchedLuminance(
  pixels: Uint8ClampedArray,
  pixelCount: number,
): Uint8Array {
  const grid = new Uint8Array(pixelCount);
  let minLum = 255;
  let maxLum = 0;

  for (const pixelIndex of grid.keys()) {
    const offset = pixelIndex * 4;
    const luminance = Math.round(
      0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2],
    );
    grid[pixelIndex] = luminance;
    if (luminance < minLum) {
      minLum = luminance;
    }
    if (luminance > maxLum) {
      maxLum = luminance;
    }
  }

  if (maxLum === minLum) {
    throw new Error(
      'Image has no contrast — choose an image with light and dark areas to create a lithophane',
    );
  }

  const lumRange = maxLum - minLum;
  for (const pixelIndex of grid.keys()) {
    grid[pixelIndex] = Math.round(((grid[pixelIndex] - minLum) * 255) / lumRange);
  }

  return grid;
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number | null): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob === null) {
          reject(new Error('Failed to encode canvas image'));
          return;
        }
        resolve(blob);
      },
      mimeType,
      quality === null ? undefined : quality,
    );
  });
}

// Decodes bytes into something drawImage accepts, keeping track of whether we
// own the ImageBitmap so callers can release its memory after drawing.
async function decodeBlob(blob: Blob): Promise<DecodedSource> {
  let bitmap: ImageBitmap;
  try {
    // 'from-image' bakes EXIF orientation into the pixels so canvases and the
    // <img>-rendered original always agree on which way is up.
    bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch {
    throw new Error('Unable to decode image data');
  }
  return { drawable: bitmap, width: bitmap.width, height: bitmap.height, ownedBitmap: bitmap };
}

function decodeInMemorySource(source: HTMLImageElement | HTMLCanvasElement): DecodedSource {
  if (source instanceof HTMLImageElement) {
    if (source.naturalWidth < 1 || source.naturalHeight < 1) {
      throw new Error('Image has not finished loading');
    }
    return {
      drawable: source,
      width: source.naturalWidth,
      height: source.naturalHeight,
      ownedBitmap: null,
    };
  }
  if (source.width < 1 || source.height < 1) {
    throw new Error('Canvas has no pixels');
  }
  return { drawable: source, width: source.width, height: source.height, ownedBitmap: null };
}

function release(decoded: DecodedSource): void {
  if (decoded.ownedBitmap !== null) {
    decoded.ownedBitmap.close();
  }
}

function computeTargetDimensions(width: number, height: number, maxLongSide: number): TargetDimensions {
  const longSide = Math.max(width, height);
  if (longSide <= maxLongSide) {
    return { width: width, height: height };
  }
  const scale = maxLongSide / longSide;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

// Removes every trailing repetition of a suffix ("-edited-edited" → "") so
// repeated edit generations never grow the stem unbounded.
function stripRepeatedSuffix(stem: string, suffix: string): string {
  let result = stem;
  while (result.endsWith(suffix) && result.length > suffix.length) {
    result = result.slice(0, result.length - suffix.length);
  }
  return result.length > 0 ? result : stem;
}

export interface SampledLuminanceGrid {
  grid: Uint8Array;
  width: number;
  height: number;
}

export function isRasterImageFile(file: File): boolean {
  if (RASTER_IMAGE_MIME_TYPES.has(file.type.toLowerCase())) {
    return true;
  }
  const lowerName = file.name.trim().toLowerCase();
  const lastDot = lowerName.lastIndexOf('.');
  if (lastDot <= 0) {
    return false;
  }
  return RASTER_IMAGE_EXTENSIONS.has(lowerName.slice(lastDot));
}

export function require2dContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d');
  if (context === null) {
    throw new Error('Canvas 2D context is unavailable in this browser');
  }
  return context;
}

export function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/**
 * Builds the filename for a derived image (`suffix` + ".png", e.g.
 * "-edited.png") that never exceeds the server's 255-character limit.
 */
export function buildDerivedFilename(originalFilename: string, suffix: string): string {
  const trimmed = originalFilename.trim();
  const dotIndex = trimmed.lastIndexOf('.');
  const stem = dotIndex > 0 ? trimmed.slice(0, dotIndex) : trimmed;
  const safeStem = stem.length > 0 ? stem : 'image';
  const strippedStem = stripRepeatedSuffix(safeStem, suffix);
  const maxStemLength = MAX_FILENAME_LENGTH - suffix.length - '.png'.length;
  return `${strippedStem.slice(0, maxStemLength)}${suffix}.png`;
}

/**
 * Builds a server-safe `.stl` filename for a curved ('arc' or 'cylinder')
 * lithophane derived from `originalFilename`.
 */
export function buildCurvedStlFilename(
  originalFilename: string,
  shape: 'arc' | 'cylinder',
): string {
  const trimmed = originalFilename.trim();
  const dotIndex = trimmed.lastIndexOf('.');
  const rawStem = dotIndex > 0 ? trimmed.slice(0, dotIndex) : trimmed;
  const safeStem = rawStem.length > 0 ? rawStem : 'lithophane';
  const suffix = `-${shape}.stl`;
  const maxStemLen = MAX_FILENAME_LENGTH - suffix.length;
  return `${safeStem.slice(0, maxStemLen)}${suffix}`;
}

/**
 * Normalizes an uploaded file's name for the multipart request: trimmed,
 * non-empty, and capped at the server's 255-character filename limit (keeping
 * a trailing extension intact when the stem has to shrink).
 */
export function buildUploadFilename(rawFilename: string): string {
  const trimmed = rawFilename.trim();
  const filename = trimmed.length > 0 ? trimmed : 'upload.png';
  if (filename.length <= MAX_FILENAME_LENGTH) {
    return filename;
  }
  const dotIndex = filename.lastIndexOf('.');
  if (dotIndex > 0) {
    const extension = filename.slice(dotIndex);
    if (extension.length < MAX_FILENAME_LENGTH) {
      return filename.slice(0, MAX_FILENAME_LENGTH - extension.length) + extension;
    }
  }
  return filename.slice(0, MAX_FILENAME_LENGTH);
}

/**
 * Downscales an uploaded file so its longest side is at most `maxLongSide`
 * (1024 px for general/reference uploads) while preserving aspect ratio.
 * Files already within the cap are returned unchanged to avoid recompression.
 */
export async function downscaleImageFile(file: File, maxLongSide: number): Promise<Blob> {
  assertMaxLongSide(maxLongSide);

  const decoded = await decodeBlob(file);
  try {
    const target = computeTargetDimensions(decoded.width, decoded.height, maxLongSide);
    if (target.width === decoded.width && target.height === decoded.height) {
      return file;
    }

    // JPEG output must not carry transparency, so flatten onto white first.
    const canvas = createCanvas(target.width, target.height);
    const context = require2dContext(canvas);
    if (file.type === 'image/jpeg') {
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, target.width, target.height);
    }
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(decoded.drawable, 0, 0, target.width, target.height);

    if (file.type === 'image/jpeg') {
      return await canvasToBlob(canvas, 'image/jpeg', 0.92);
    }
    return await canvasToBlob(canvas, 'image/png', 1);
  } finally {
    release(decoded);
  }
}

/**
 * Prepares a lithophane heightmap: flattens transparency onto solid white,
 * converts to grayscale, stretches the luminance range across the full
 * 0..255 spectrum, downscales the long side to `maxLongSide` (300 px) with
 * both dimensions clamped to at least 2 px, and returns an opaque PNG Blob
 * plus its pixel dimensions. Uniform (zero-contrast) images are rejected so
 * the failure happens before any upload.
 */
export async function prepareLithophaneImage(
  imageSource: Blob | HTMLImageElement | HTMLCanvasElement,
  maxLongSide: number,
): Promise<{ pngBlob: Blob; width: number; height: number }> {
  assertMaxLongSide(maxLongSide);

  let decoded: DecodedSource;
  if (imageSource instanceof Blob) {
    decoded = await decodeBlob(imageSource);
  } else {
    decoded = decodeInMemorySource(imageSource);
  }

  try {
    const scaled = computeTargetDimensions(decoded.width, decoded.height, maxLongSide);
    // generateLithophaneScad requires integer dimensions of at least 2 px per
    // axis (surface() divides by pixels - 1), so banner or 1 px images are
    // clamped here instead of failing later.
    const width = Math.max(2, scaled.width);
    const height = Math.max(2, scaled.height);
    const canvas = createCanvas(width, height);
    const context = require2dContext(canvas);

    // D-10: erased/transparent areas flatten to white so lithophanes treat
    // them as thinnest rather than holes.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(decoded.drawable, 0, 0, width, height);

    const imageData = context.getImageData(0, 0, width, height);
    const pixels = imageData.data;
    // Pass 1 & 2 — Rec.601 grayscale + linear stretch [minLum..maxLum] -> [0..255].
    // OpenSCAD's surface() only grounds the relief on the base cube when the
    // heightmap spans the full range; a missing 0 or 255 would leave the mesh
    // floating mid-air (Genus -1).
    const stretchedGrid = extractContrastStretchedLuminance(pixels, width * height);
    for (const pixelIndex of stretchedGrid.keys()) {
      const stretched = stretchedGrid[pixelIndex];
      const offset = pixelIndex * 4;
      pixels[offset] = stretched;
      pixels[offset + 1] = stretched;
      pixels[offset + 2] = stretched;
      pixels[offset + 3] = 255;
    }
    context.putImageData(imageData, 0, 0);

    const pngBlob = await canvasToBlob(canvas, 'image/png', 1);
    return { pngBlob: pngBlob, width: width, height: height };
  } finally {
    release(decoded);
  }
}

/**
 * Decodes an image Blob onto an offscreen canvas (white-flattened, high-quality
 * downscaled to `maxLongSide` with each axis >= 2 px) and returns a
 * contrast-stretched Rec.601 grayscale luminance grid for curved lithophanes.
 */
export async function sampleCurvedLuminanceGrid(
  sourceBlob: Blob,
  maxLongSide: number,
): Promise<SampledLuminanceGrid> {
  assertMaxLongSide(maxLongSide);

  const decoded = await decodeBlob(sourceBlob);
  try {
    const scaled = computeTargetDimensions(decoded.width, decoded.height, maxLongSide);
    const width = Math.max(2, scaled.width);
    const height = Math.max(2, scaled.height);
    const canvas = createCanvas(width, height);
    const context = require2dContext(canvas);

    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(decoded.drawable, 0, 0, width, height);

    const pixels = context.getImageData(0, 0, width, height).data;
    const grid = extractContrastStretchedLuminance(pixels, width * height);
    return { grid, width, height };
  } finally {
    release(decoded);
  }
}
