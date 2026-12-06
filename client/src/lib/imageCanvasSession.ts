// Non-destructive offscreen canvas editing session: eraser strokes with an
// undo stack, crop, and brightness/contrast/invert/grayscale adjustments.
// All public coordinates are IMAGE PIXEL coordinates of the current working
// image, so callers never deal with display scaling; renderToCanvas stretches
// the composite to whatever backing store the target canvas already has.
// Zero React imports.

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
  private strokeActive: boolean;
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
    this.strokeActive = false;
    this.strokeLastPoint = null;
  }

  beginEraseStroke(x: number, y: number, brushRadius: number): void {
    assertFiniteNumber(x, 'x');
    assertFiniteNumber(y, 'y');
    assertBrushRadius(brushRadius);
    // Finalize any dangling stroke first so the new snapshot pairs with the
    // new stroke only.
    this.endEraseStroke();
    this.pushUndoSnapshot();
    this.strokeActive = true;
    this.eraseDot(x, y, brushRadius);
    this.strokeLastPoint = { x: x, y: y };
  }

  continueEraseStroke(x: number, y: number, brushRadius: number): void {
    assertFiniteNumber(x, 'x');
    assertFiniteNumber(y, 'y');
    assertBrushRadius(brushRadius);
    if (!this.strokeActive) {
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
    this.strokeActive = false;
    this.strokeLastPoint = null;
  }

  undo(): boolean {
    const snapshot = this.undoStack.pop();
    if (snapshot === undefined) {
      return false;
    }
    this.strokeActive = false;
    this.strokeLastPoint = null;
    this.baseCanvas = snapshot;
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

    this.pushUndoSnapshot();
    const cropped = createCanvas(width, height);
    const context = require2dContext(cropped);
    context.drawImage(this.baseCanvas, x, y, width, height, 0, 0, width, height);
    this.baseCanvas = cropped;
  }

  reset(): void {
    this.baseCanvas = createCanvas(this.sourceWidth, this.sourceHeight);
    const context = require2dContext(this.baseCanvas);
    context.drawImage(this.source, 0, 0);
    this.undoStack = [];
    this.strokeActive = false;
    this.strokeLastPoint = null;
    this.adjustments = {
      brightness: DEFAULT_ADJUSTMENTS.brightness,
      contrast: DEFAULT_ADJUSTMENTS.contrast,
      invert: DEFAULT_ADJUSTMENTS.invert,
      grayscale: DEFAULT_ADJUSTMENTS.grayscale,
    };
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
    const context = require2dContext(output);
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, output.width, output.height);
    context.filter = buildFilterString(this.adjustments);
    context.drawImage(this.baseCanvas, 0, 0);
    context.filter = 'none';
    return canvasToPngBlob(output);
  }

  getDimensions(): CanvasDimensions {
    return { width: this.baseCanvas.width, height: this.baseCanvas.height };
  }

  private pushUndoSnapshot(): void {
    this.undoStack.push(cloneCanvas(this.baseCanvas));
    if (this.undoStack.length > MAX_UNDO_SNAPSHOTS) {
      this.undoStack.shift();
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
}
