// Non-destructive offscreen canvas editing session: eraser brush, magic-wand
// background eraser, draw brush strokes with a shared undo stack, crop, and
// brightness/contrast/invert/grayscale adjustments.
// All public coordinates are IMAGE PIXEL coordinates of the current working
// image, so callers never deal with display scaling; renderToCanvas stretches
// the composite to whatever backing store the target canvas already has.
// Zero React imports.

import { createCanvas, require2dContext } from './imageUtils';

type StrokeMode = 'none' | 'erase' | 'draw';

interface Point {
  x: number;
  y: number;
}

const DEFAULT_ADJUSTMENTS: ImageAdjustments = {
  brightness: 0,
  contrast: 0,
  invert: false,
  grayscale: false,
};

// Bounds memory: each undo entry is a full canvas snapshot of the working image.
const MAX_UNDO_SNAPSHOTS = 10;

function releaseCanvas(canvas: HTMLCanvasElement): void {
  canvas.width = 0;
  canvas.height = 0;
}

function cloneCanvas(source: HTMLCanvasElement): HTMLCanvasElement {
  const copy = createCanvas(source.width, source.height);
  const context = require2dContext(copy);
  context.drawImage(source, 0, 0);
  return copy;
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob === null) {
        reject(new Error('Failed to encode PNG image'));
        return;
      }
      resolve(blob);
    }, 'image/png');
  });
}

function assertFiniteNumber(value: number, name: string): void {
  if (!Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
}

function assertBrushRadius(brushRadius: number): void {
  assertFiniteNumber(brushRadius, 'brushRadius');
  if (brushRadius <= 0) {
    throw new Error('brushRadius must be greater than zero');
  }
}

function assertDrawColor(color: DrawBrushColor): void {
  if (color !== '#000000' && color !== '#ffffff') {
    throw new Error('color must be #000000 or #ffffff');
  }
}

function matchesSeedColor(
  data: Uint8ClampedArray,
  pixelIndex: number,
  seedR: number,
  seedG: number,
  seedB: number,
  toleranceSq: number,
): boolean {
  const offset = pixelIndex * 4;
  if (data[offset + 3] === 0) {
    return false;
  }
  const dr = data[offset] - seedR;
  const dg = data[offset + 1] - seedG;
  const db = data[offset + 2] - seedB;
  return dr * dr + dg * dg + db * db <= toleranceSq;
}

function formatFactor(value: number): string {
  return Number(value.toFixed(4)).toString();
}

// CSS filter chain applied at draw time so adjustments stay non-destructive
// and recomputation is GPU-accelerated instead of a per-pixel loop.
function buildFilterString(adjustments: ImageAdjustments): string {
  const parts: string[] = [];
  if (adjustments.brightness !== 0) {
    parts.push(`brightness(${formatFactor(1 + adjustments.brightness / 100)})`);
  }
  if (adjustments.contrast !== 0) {
    parts.push(`contrast(${formatFactor(1 + adjustments.contrast / 100)})`);
  }
  if (adjustments.grayscale) {
    parts.push('grayscale(1)');
  }
  if (adjustments.invert) {
    parts.push('invert(1)');
  }
  if (parts.length === 0) {
    return 'none';
  }
  return parts.join(' ');
}

function assertAdjustments(adjustments: ImageAdjustments): void {
  assertFiniteNumber(adjustments.brightness, 'brightness');
  assertFiniteNumber(adjustments.contrast, 'contrast');
  if (adjustments.brightness < -100 || adjustments.brightness > 100) {
    throw new Error('brightness must be between -100 and 100');
  }
  if (adjustments.contrast < -100 || adjustments.contrast > 100) {
    throw new Error('contrast must be between -100 and 100');
  }
  if (typeof adjustments.invert !== 'boolean') {
    throw new Error('invert must be a boolean');
  }
  if (typeof adjustments.grayscale !== 'boolean') {
    throw new Error('grayscale must be a boolean');
  }
}

export type DrawBrushColor = '#000000' | '#ffffff';

export interface ImageAdjustments {
  brightness: number;
  contrast: number;
  invert: boolean;
  grayscale: boolean;
}

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CanvasDimensions {
  width: number;
  height: number;
}

/**
 * Owns the mutable editing state for one image. The source passed to the
 * constructor is copied immediately and never modified; every mutation lands
 * on an internal working canvas that undo snapshots can roll back.
 */
export class ImageCanvasSession {
  private source: HTMLImageElement | ImageBitmap;
  private sourceWidth: number;
  private sourceHeight: number;
  private baseCanvas: HTMLCanvasElement;
  private adjustments: ImageAdjustments;
  private undoStack: HTMLCanvasElement[];
  private strokeMode: StrokeMode;
  private strokeLastPoint: Point | null;

  constructor(source: HTMLImageElement | ImageBitmap) {
    let width = 0;
    let height = 0;
    if (source instanceof HTMLImageElement) {
      width = source.naturalWidth;
      height = source.naturalHeight;
    } else {
      width = source.width;
      height = source.height;
    }
    if (width < 1 || height < 1) {
      throw new Error('Image has no pixels to edit');
    }

    this.source = source;
    this.sourceWidth = width;
    this.sourceHeight = height;
    this.baseCanvas = createCanvas(width, height);
    const context = require2dContext(this.baseCanvas);
    context.drawImage(source, 0, 0);
    this.adjustments = {
      brightness: DEFAULT_ADJUSTMENTS.brightness,
      contrast: DEFAULT_ADJUSTMENTS.contrast,
      invert: DEFAULT_ADJUSTMENTS.invert,
      grayscale: DEFAULT_ADJUSTMENTS.grayscale,
    };
    this.undoStack = [];
    this.strokeMode = 'none';
    this.strokeLastPoint = null;
  }

  beginEraseStroke(x: number, y: number, brushRadius: number): void {
    assertFiniteNumber(x, 'x');
    assertFiniteNumber(y, 'y');
    assertBrushRadius(brushRadius);
    // Finalize any dangling stroke first so the new snapshot pairs with the
    // new stroke only.
    this.endActiveStroke();
    this.pushUndoSnapshot();
    this.strokeMode = 'erase';
    this.eraseDot(x, y, brushRadius);
    this.strokeLastPoint = { x: x, y: y };
  }

  continueEraseStroke(x: number, y: number, brushRadius: number): void {
    assertFiniteNumber(x, 'x');
    assertFiniteNumber(y, 'y');
    assertBrushRadius(brushRadius);
    if (this.strokeMode !== 'erase') {
      // Tolerate move events that arrive without a matching press: treat them
      // as the start of a stroke so undo still rolls the whole dot back.
      this.beginEraseStroke(x, y, brushRadius);
      return;
    }
    const last = this.strokeLastPoint;
    if (last !== null) {
      this.eraseSegment(last, { x: x, y: y }, brushRadius);
    }
    this.eraseDot(x, y, brushRadius);
    this.strokeLastPoint = { x: x, y: y };
  }

  endEraseStroke(): void {
    if (this.strokeMode === 'erase') {
      this.endActiveStroke();
    }
  }

  beginDrawStroke(x: number, y: number, brushRadius: number, color: DrawBrushColor): void {
    assertFiniteNumber(x, 'x');
    assertFiniteNumber(y, 'y');
    assertBrushRadius(brushRadius);
    assertDrawColor(color);
    this.endActiveStroke();
    this.pushUndoSnapshot();
    this.strokeMode = 'draw';
    this.drawDot(x, y, brushRadius, color);
    this.strokeLastPoint = { x: x, y: y };
  }

  continueDrawStroke(x: number, y: number, brushRadius: number, color: DrawBrushColor): void {
    assertFiniteNumber(x, 'x');
    assertFiniteNumber(y, 'y');
    assertBrushRadius(brushRadius);
    assertDrawColor(color);
    if (this.strokeMode !== 'draw') {
      this.beginDrawStroke(x, y, brushRadius, color);
      return;
    }
    const last = this.strokeLastPoint;
    if (last !== null) {
      this.drawSegment(last, { x: x, y: y }, brushRadius, color);
    }
    this.drawDot(x, y, brushRadius, color);
    this.strokeLastPoint = { x: x, y: y };
  }

  endDrawStroke(): void {
    if (this.strokeMode === 'draw') {
      this.endActiveStroke();
    }
  }

  /**
   * Erases all contiguous non-transparent pixels starting at `(canvasX, canvasY)`
   * whose Euclidean RGB distance from the seed pixel is within `tolerance`.
   * Pushes an undo snapshot before modifying pixels and returns `true` when at
   * least one pixel was erased.
   */
  magicWandErase(canvasX: number, canvasY: number, tolerance: number): boolean {
    assertFiniteNumber(canvasX, 'canvasX');
    assertFiniteNumber(canvasY, 'canvasY');
    assertFiniteNumber(tolerance, 'tolerance');
    if (tolerance < 0) {
      throw new Error('tolerance must be zero or greater');
    }

    this.endActiveStroke();

    const width = this.baseCanvas.width;
    const height = this.baseCanvas.height;
    if (canvasX < 0 || canvasX >= width || canvasY < 0 || canvasY >= height) {
      return false;
    }
    const startX = Math.floor(canvasX);
    const startY = Math.floor(canvasY);

    const context = require2dContext(this.baseCanvas);
    const imageData = context.getImageData(0, 0, width, height);
    const data = imageData.data;

    const seedIndex = startY * width + startX;
    const seedOffset = seedIndex * 4;
    if (data[seedOffset + 3] === 0) {
      return false;
    }

    const seedR = data[seedOffset];
    const seedG = data[seedOffset + 1];
    const seedB = data[seedOffset + 2];
    const toleranceSq = tolerance * tolerance;

    const totalPixels = width * height;
    const visited = new Uint8Array(totalPixels);
    const queue = new Int32Array(totalPixels);
    let head = 0;
    let tail = 0;

    visited[seedIndex] = 1;
    queue[tail] = seedIndex;
    tail += 1;

    let erasedCount = 0;

    while (head < tail) {
      const pixel = queue[head];
      head += 1;

      const offset = pixel * 4;
      data[offset] = 0;
      data[offset + 1] = 0;
      data[offset + 2] = 0;
      data[offset + 3] = 0;
      erasedCount += 1;

      const px = pixel % width;
      const py = (pixel - px) / width;

      if (px > 0) {
        const left = pixel - 1;
        if (visited[left] === 0) {
          visited[left] = 1;
          if (matchesSeedColor(data, left, seedR, seedG, seedB, toleranceSq)) {
            queue[tail] = left;
            tail += 1;
          }
        }
      }

      if (px + 1 < width) {
        const right = pixel + 1;
        if (visited[right] === 0) {
          visited[right] = 1;
          if (matchesSeedColor(data, right, seedR, seedG, seedB, toleranceSq)) {
            queue[tail] = right;
            tail += 1;
          }
        }
      }

      if (py > 0) {
        const up = pixel - width;
        if (visited[up] === 0) {
          visited[up] = 1;
          if (matchesSeedColor(data, up, seedR, seedG, seedB, toleranceSq)) {
            queue[tail] = up;
            tail += 1;
          }
        }
      }

      if (py + 1 < height) {
        const down = pixel + width;
        if (visited[down] === 0) {
          visited[down] = 1;
          if (matchesSeedColor(data, down, seedR, seedG, seedB, toleranceSq)) {
            queue[tail] = down;
            tail += 1;
          }
        }
      }
    }

    if (erasedCount === 0) {
      return false;
    }

    this.pushUndoSnapshot();
    context.putImageData(imageData, 0, 0);
    return true;
  }

  undo(): boolean {
    const snapshot = this.undoStack.pop();
    if (snapshot === undefined) {
      return false;
    }
    this.endActiveStroke();
    const previous = this.baseCanvas;
    this.baseCanvas = snapshot;
    releaseCanvas(previous);
    return true;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  setAdjustments(adjustments: ImageAdjustments): void {
    assertAdjustments(adjustments);
    this.adjustments = {
      brightness: adjustments.brightness,
      contrast: adjustments.contrast,
      invert: adjustments.invert,
      grayscale: adjustments.grayscale,
    };
  }

  applyCrop(rect: CropRect): void {
    assertFiniteNumber(rect.x, 'x');
    assertFiniteNumber(rect.y, 'y');
    assertFiniteNumber(rect.width, 'width');
    assertFiniteNumber(rect.height, 'height');

    const x = Math.round(rect.x);
    const y = Math.round(rect.y);
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    if (width < 1 || height < 1) {
      throw new Error('Crop width and height must be at least one pixel');
    }
    if (x < 0 || y < 0) {
      throw new Error('Crop origin must be within the image');
    }
    if (x + width > this.baseCanvas.width || y + height > this.baseCanvas.height) {
      throw new Error('Crop extends beyond the image');
    }

    this.endActiveStroke();
    this.pushUndoSnapshot();
    const cropped = createCanvas(width, height);
    const context = require2dContext(cropped);
    context.drawImage(this.baseCanvas, x, y, width, height, 0, 0, width, height);
    const previous = this.baseCanvas;
    this.baseCanvas = cropped;
    releaseCanvas(previous);
  }

  reset(): void {
    const previousBase = this.baseCanvas;
    const previousStack = this.undoStack;
    this.baseCanvas = createCanvas(this.sourceWidth, this.sourceHeight);
    const context = require2dContext(this.baseCanvas);
    context.drawImage(this.source, 0, 0);
    this.undoStack = [];
    releaseCanvas(previousBase);
    for (const snapshot of previousStack) {
      releaseCanvas(snapshot);
    }
    this.endActiveStroke();
    this.adjustments = {
      brightness: DEFAULT_ADJUSTMENTS.brightness,
      contrast: DEFAULT_ADJUSTMENTS.contrast,
      invert: DEFAULT_ADJUSTMENTS.invert,
      grayscale: DEFAULT_ADJUSTMENTS.grayscale,
    };
  }

  dispose(): void {
    this.endActiveStroke();
    releaseCanvas(this.baseCanvas);
    for (const snapshot of this.undoStack) {
      releaseCanvas(snapshot);
    }
    this.undoStack = [];
  }

  renderToCanvas(target: HTMLCanvasElement): void {
    const context = require2dContext(target);
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, target.width, target.height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    // Erased pixels stay transparent here; the preview supplies its own
    // checkerboard or white backdrop. Export flattens them to white.
    context.filter = buildFilterString(this.adjustments);
    context.drawImage(this.baseCanvas, 0, 0, target.width, target.height);
    context.filter = 'none';
  }

  async exportPngBlob(): Promise<Blob> {
    const output = createCanvas(this.baseCanvas.width, this.baseCanvas.height);
    try {
      const context = require2dContext(output);
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, output.width, output.height);
      context.filter = buildFilterString(this.adjustments);
      context.drawImage(this.baseCanvas, 0, 0);
      context.filter = 'none';
      return await canvasToPngBlob(output);
    } finally {
      releaseCanvas(output);
    }
  }

  getDimensions(): CanvasDimensions {
    return { width: this.baseCanvas.width, height: this.baseCanvas.height };
  }

  private endActiveStroke(): void {
    this.strokeMode = 'none';
    this.strokeLastPoint = null;
  }

  private pushUndoSnapshot(): void {
    this.undoStack.push(cloneCanvas(this.baseCanvas));
    if (this.undoStack.length > MAX_UNDO_SNAPSHOTS) {
      const evicted = this.undoStack.shift();
      if (evicted !== undefined) {
        releaseCanvas(evicted);
      }
    }
  }

  // destination-out punches alpha out of the working canvas, leaving erased
  // pixels transparent for later white flattening on export.
  private eraseDot(x: number, y: number, brushRadius: number): void {
    const context = require2dContext(this.baseCanvas);
    context.globalCompositeOperation = 'destination-out';
    context.fillStyle = 'rgba(0, 0, 0, 1)';
    context.beginPath();
    context.arc(x, y, brushRadius, 0, Math.PI * 2);
    context.fill();
    context.globalCompositeOperation = 'source-over';
  }

  private eraseSegment(from: Point, to: Point, brushRadius: number): void {
    const context = require2dContext(this.baseCanvas);
    context.globalCompositeOperation = 'destination-out';
    context.strokeStyle = 'rgba(0, 0, 0, 1)';
    context.lineWidth = brushRadius * 2;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.stroke();
    context.globalCompositeOperation = 'source-over';
  }

  private drawDot(x: number, y: number, brushRadius: number, color: DrawBrushColor): void {
    const context = require2dContext(this.baseCanvas);
    context.globalCompositeOperation = 'source-over';
    context.fillStyle = color;
    context.beginPath();
    context.arc(x, y, brushRadius, 0, Math.PI * 2);
    context.fill();
  }

  private drawSegment(
    from: Point,
    to: Point,
    brushRadius: number,
    color: DrawBrushColor,
  ): void {
    const context = require2dContext(this.baseCanvas);
    context.globalCompositeOperation = 'source-over';
    context.strokeStyle = color;
    context.lineWidth = brushRadius * 2;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.stroke();
  }
}
