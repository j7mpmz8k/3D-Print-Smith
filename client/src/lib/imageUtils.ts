// Shared canvas image pipeline: caps upload sizes for general/reference
// uploads and pre-bakes lithophane heightmaps (white-flattened, grayscale,
// ≤ 300 px long side). Pure browser DOM/canvas code — zero React imports.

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

function assertMaxLongSide(maxLongSide: number): void {
  if (!Number.isInteger(maxLongSide) || maxLongSide < 1) {
    throw new Error('maxLongSide must be a positive integer');
  }
}

function require2dContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const context = canvas.getContext('2d');
  if (context === null) {
    throw new Error('Canvas 2D context is unavailable in this browser');
  }
  return context;
}

function createCanvas(width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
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
 * converts to grayscale, downscales the long side to `maxLongSide` (300 px),
 * and returns an opaque PNG Blob plus its pixel dimensions.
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
    const target = computeTargetDimensions(decoded.width, decoded.height, maxLongSide);
    const canvas = createCanvas(target.width, target.height);
    const context = require2dContext(canvas);

    // D-10: erased/transparent areas flatten to white so lithophanes treat
    // them as thinnest rather than holes.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, target.width, target.height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(decoded.drawable, 0, 0, target.width, target.height);

    const imageData = context.getImageData(0, 0, target.width, target.height);
    const pixels = imageData.data;
    // Iterating byte indices (rather than a C-style counter) keeps the loop a
    // plain for...of; offsets that are not a channel start are skipped.
    for (const offset of pixels.keys()) {
      if (offset % 4 !== 0) {
        continue;
      }
      const luminance = Math.round(
        0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2],
      );
      pixels[offset] = luminance;
      pixels[offset + 1] = luminance;
      pixels[offset + 2] = luminance;
      pixels[offset + 3] = 255;
    }
    context.putImageData(imageData, 0, 0);

    const pngBlob = await canvasToBlob(canvas, 'image/png', 1);
    return { pngBlob: pngBlob, width: target.width, height: target.height };
  } finally {
    release(decoded);
  }
}
