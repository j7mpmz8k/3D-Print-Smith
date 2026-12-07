import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import { ApiError, fetchBytes, getApiErrorMessage } from '../api/httpClient';
import type { ImageMeta } from '../api/imagesApi';
import { generateCadImportScad } from '../lib/cadConverter';
import { generateCurvedLithophaneStl } from '../lib/curvedLithophane';
import type { CurvedLithophaneOptions, LithophaneShape } from '../lib/curvedLithophane';
import { buildDerivedFilename, prepareLithophaneImage } from '../lib/imageUtils';
import { generateLithophaneScad } from '../lib/lithophaneGenerator';
import type { LithophaneParams } from '../lib/lithophaneGenerator';
import ErrorBanner from './ErrorBanner';
import './LithophaneForm.css';

interface LithophaneFormProps {
  image: ImageMeta;
  onUploadImage: (
    file: Blob,
    filename: string,
    derivedFromImageId: number | null,
  ) => Promise<ImageMeta>;
  onUploadCadAsset: (
    file: Blob,
    filename: string,
    storedFormat: CadStoredFormat,
    sourceFormat: string,
  ) => Promise<CadAssetMeta>;
  onSaveLithophaneVersion: (scadCode: string, prompt: string) => Promise<void>;
  onClose: () => void;
}

interface SampledLuminanceGrid {
  grid: Uint8Array;
  width: number;
  height: number;
}

// Practical millimetre bounds matching lithophaneGenerator and curvedLithophane.
const MIN_WIDTH_MM = 1;
const MAX_WIDTH_MM = 10000;
const MIN_THICKNESS_MM = 0.05;
const MIN_THICKNESS_RANGE_MM = 0.05;
const MIN_BORDER_MM = 0.05;

const CURVED_MAX_LONG_SIDE = 180;
const CURVED_MIN_WIDTH_MM = 10;
const CURVED_MAX_WIDTH_MM = 220;
const CURVED_MIN_THICKNESS_MM = 0.4;
const CURVED_MAX_THICKNESS_MM = 12;
const CURVED_MAX_BORDER_MM = 10;
const MIN_ARC_DEGREES = 60;
const MAX_ARC_DEGREES = 240;
const DEFAULT_ARC_DEGREES = 120;
const MAX_FILENAME_LENGTH = 255;

function formatDimension(value: number): string {
  return Number(value.toFixed(1)).toString();
}

// Blank or whitespace-only input is a user mistake, not a silent zero: every
// numeric field must carry a finite value before Number() is trusted.
function parseMmInput(rawInput: string, label: string): number {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} is required.`);
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value)) {
    throw new Error(`${label} must be a number.`);
  }
  return value;
}

function parseFlatLithophaneParams(
  widthInput: string,
  minInput: string,
  maxInput: string,
  invert: boolean,
  borderInput: string,
): LithophaneParams {
  const widthMm = parseMmInput(widthInput, 'Width');
  const minThicknessMm = parseMmInput(minInput, 'Minimum thickness');
  const maxThicknessMm = parseMmInput(maxInput, 'Maximum thickness');
  const borderWidthMm = parseMmInput(borderInput, 'Border width');

  if (widthMm < MIN_WIDTH_MM || widthMm > MAX_WIDTH_MM) {
    throw new Error(`Width must be between ${MIN_WIDTH_MM} and ${MAX_WIDTH_MM} mm.`);
  }
  if (minThicknessMm < MIN_THICKNESS_MM) {
    throw new Error(`Minimum thickness must be at least ${MIN_THICKNESS_MM} mm.`);
  }
  if (maxThicknessMm - minThicknessMm < MIN_THICKNESS_RANGE_MM) {
    throw new Error(
      `Maximum thickness must be at least ${MIN_THICKNESS_RANGE_MM} mm thicker than minimum thickness.`,
    );
  }
  if (borderWidthMm !== 0 && borderWidthMm < MIN_BORDER_MM) {
    throw new Error(`Border width must be 0 mm or at least ${MIN_BORDER_MM} mm.`);
  }

  return {
    widthMm,
    minThicknessMm,
    maxThicknessMm,
    invert,
    borderWidthMm,
  };
}

function parseCurvedLithophaneParams(
  shape: 'arc' | 'cylinder',
  widthInput: string,
  minInput: string,
  maxInput: string,
  invert: boolean,
  borderInput: string,
  arcDegrees: number,
): CurvedLithophaneOptions {
  const widthMm = parseMmInput(widthInput, shape === 'cylinder' ? 'Circumference' : 'Width');
  const minThicknessMm = parseMmInput(minInput, 'Minimum thickness');
  const maxThicknessMm = parseMmInput(maxInput, 'Maximum thickness');
  const borderMm = parseMmInput(borderInput, 'Border width');

  if (widthMm < CURVED_MIN_WIDTH_MM || widthMm > CURVED_MAX_WIDTH_MM) {
    const label = shape === 'cylinder' ? 'Circumference' : 'Width';
    throw new Error(`${label} must be between ${CURVED_MIN_WIDTH_MM} and ${CURVED_MAX_WIDTH_MM} mm.`);
  }
  if (minThicknessMm < CURVED_MIN_THICKNESS_MM) {
    throw new Error(`Minimum thickness must be at least ${CURVED_MIN_THICKNESS_MM} mm.`);
  }
  if (maxThicknessMm > CURVED_MAX_THICKNESS_MM) {
    throw new Error(`Maximum thickness must be at most ${CURVED_MAX_THICKNESS_MM} mm.`);
  }
  if (maxThicknessMm <= minThicknessMm) {
    throw new Error('Maximum thickness must be thicker than minimum thickness.');
  }
  if (borderMm < 0 || borderMm > CURVED_MAX_BORDER_MM) {
    throw new Error(`Border width must be between 0 and ${CURVED_MAX_BORDER_MM} mm.`);
  }
  if (shape === 'arc' && (arcDegrees < MIN_ARC_DEGREES || arcDegrees > MAX_ARC_DEGREES)) {
    throw new Error(`Arc angle must be between ${MIN_ARC_DEGREES} and ${MAX_ARC_DEGREES} degrees.`);
  }

  return {
    shape,
    widthMm,
    minThicknessMm,
    maxThicknessMm,
    invert,
    borderMm,
    arcDegrees,
  };
}

function buildCurvedStlFilename(originalFilename: string, shape: 'arc' | 'cylinder'): string {
  const trimmed = originalFilename.trim();
  const dotIndex = trimmed.lastIndexOf('.');
  const rawStem = dotIndex > 0 ? trimmed.slice(0, dotIndex) : trimmed;
  const safeStem = rawStem.length > 0 ? rawStem : 'lithophane';
  const suffix = `-${shape}.stl`;
  const maxStemLen = MAX_FILENAME_LENGTH - suffix.length;
  return `${safeStem.slice(0, maxStemLen)}${suffix}`;
}

async function sampleCurvedLuminanceGrid(
  sourceBlob: Blob,
  maxLongSide: number,
): Promise<SampledLuminanceGrid> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(sourceBlob, { imageOrientation: 'from-image' });
  } catch {
    throw new Error('Unable to decode image data.');
  }

  try {
    const longSide = Math.max(bitmap.width, bitmap.height);
    const scale = longSide <= maxLongSide ? 1 : maxLongSide / longSide;
    const width = Math.max(2, Math.round(bitmap.width * scale));
    const height = Math.max(2, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (context === null) {
      throw new Error('Canvas 2D context is unavailable in this browser.');
    }

    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, width, height);

    const pixels = context.getImageData(0, 0, width, height).data;
    const grid = new Uint8Array(width * height);
    let minLum = 255;
    let maxLum = 0;

    for (const pixelIndex of grid.keys()) {
      const offset = pixelIndex * 4;
      const lum = Math.round(
        0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2],
      );
      grid[pixelIndex] = lum;
      if (lum < minLum) {
        minLum = lum;
      }
      if (lum > maxLum) {
        maxLum = lum;
      }
    }

    if (maxLum === minLum) {
      throw new Error(
        'Image has no contrast — choose an image with light and dark areas to create a lithophane.',
      );
    }

    const lumRange = maxLum - minLum;
    for (const pixelIndex of grid.keys()) {
      grid[pixelIndex] = Math.round(((grid[pixelIndex] - minLum) * 255) / lumRange);
    }

    return { grid, width, height };
  } finally {
    bitmap.close();
  }
}

function formatEstimatedSize(
  image: ImageMeta,
  shape: LithophaneShape,
  widthInput: string,
  borderInput: string,
  maxThicknessInput: string,
  arcDegrees: number,
): string {
  const widthMm = Number(widthInput);
  const borderMm = Number(borderInput);
  const maxThicknessMm = Number(maxThicknessInput);
  if (
    !Number.isFinite(widthMm) ||
    widthMm <= 0 ||
    !Number.isFinite(borderMm) ||
    borderMm < 0 ||
    image.width < 2 ||
    image.height < 2
  ) {
    return '';
  }

  switch (shape) {
    case 'flat': {
      const depthMm = (widthMm * (image.height - 1)) / (image.width - 1);
      const totalWidth = widthMm + 2 * borderMm;
      const totalDepth = depthMm + 2 * borderMm;
      return `Estimated footprint: ${formatDimension(totalWidth)} × ${formatDimension(totalDepth)} mm`;
    }
    case 'arc': {
      const heightMm = widthMm * (image.height / image.width);
      return `Estimated arc: ${formatDimension(widthMm)} mm wide × ${formatDimension(heightMm)} mm tall (${arcDegrees}°)`;
    }
    case 'cylinder': {
      const heightMm = widthMm * (image.height / image.width);
      const thicknessAdd = Number.isFinite(maxThicknessMm) && maxThicknessMm > 0 ? 2 * maxThicknessMm : 0;
      const outerDiameterMm = widthMm / Math.PI + thicknessAdd;
      return `Estimated cylinder: Ø ${formatDimension(outerDiameterMm)} × ${formatDimension(heightMm)} mm tall`;
    }
  }
}

function getSourceHint(shape: LithophaneShape): string {
  if (shape === 'flat') {
    return 'Image is converted to grayscale, flattened onto white, and capped at 300 px for fast 3D rendering.';
  }
  return 'Image is sampled at ≤ 180 px grayscale, flattened onto white, and built as a watertight binary STL mesh.';
}

export default function LithophaneForm(props: LithophaneFormProps) {
  const onClose = props.onClose;
  const [shape, setShape] = useState<LithophaneShape>('flat');
  const [arcDegrees, setArcDegrees] = useState(DEFAULT_ARC_DEGREES);
  const [widthInput, setWidthInput] = useState('100');
  const [minThicknessInput, setMinThicknessInput] = useState('0.8');
  const [maxThicknessInput, setMaxThicknessInput] = useState('3.0');
  const [invert, setInvert] = useState(true);
  const [borderWidthInput, setBorderWidthInput] = useState('0');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      if (abortControllerRef.current !== null) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape' && !submitting) {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [submitting, onClose]);

  async function handleFlatSubmit(
    params: LithophaneParams,
    sourceBlob: Blob,
    signal: AbortSignal,
  ): Promise<void> {
    const prepared = await prepareLithophaneImage(sourceBlob, 300);
    if (signal.aborted) {
      return;
    }

    const filename = buildDerivedFilename(props.image.originalFilename, '-lithophane');
    const uploaded = await props.onUploadImage(
      prepared.pngBlob,
      filename,
      props.image.imageId,
    );
    if (signal.aborted) {
      return;
    }

    const scadCode = generateLithophaneScad(
      uploaded.imageId,
      prepared.width,
      prepared.height,
      params,
    );
    const widthLabel = Number(params.widthMm.toFixed(2)).toString();
    const prompt = `Lithophane from ${props.image.originalFilename} (${widthLabel}mm)`;
    await props.onSaveLithophaneVersion(scadCode, prompt);
  }

  async function handleCurvedSubmit(
    options: CurvedLithophaneOptions,
    sourceBlob: Blob,
    signal: AbortSignal,
  ): Promise<void> {
    const sampled = await sampleCurvedLuminanceGrid(sourceBlob, CURVED_MAX_LONG_SIDE);
    if (signal.aborted) {
      return;
    }

    const stlBuffer = generateCurvedLithophaneStl(
      sampled.grid,
      sampled.width,
      sampled.height,
      options,
    );
    const stlBlob = new Blob([stlBuffer], { type: 'model/stl' });
    const stlFilename = buildCurvedStlFilename(props.image.originalFilename, options.shape);
    const asset = await props.onUploadCadAsset(stlBlob, stlFilename, 'stl', 'stl');
    if (signal.aborted) {
      return;
    }

    const scadCode = generateCadImportScad(
      {
        filename: asset.filename,
        originalFilename: asset.originalFilename,
        storedFormat: 'stl',
      },
      { extrudeHeightMm: 5, svgDpi: 96, center2d: true },
    );
    const widthLabel = Number(options.widthMm.toFixed(2)).toString();
    const shapeLabel =
      options.shape === 'cylinder'
        ? `Cylinder lithophane (${widthLabel}mm)`
        : `Curved lithophane (${options.arcDegrees}°, ${widthLabel}mm)`;
    const prompt = `${shapeLabel} from ${props.image.originalFilename}`;
    await props.onSaveLithophaneVersion(scadCode, prompt);
  }

  async function handleSubmit(formEvent: FormEvent<HTMLFormElement>): Promise<void> {
    formEvent.preventDefault();
    if (submitting) {
      return;
    }

    let flatParams: LithophaneParams | null = null;
    let curvedOptions: CurvedLithophaneOptions | null = null;
    try {
      if (shape === 'flat') {
        flatParams = parseFlatLithophaneParams(
          widthInput,
          minThicknessInput,
          maxThicknessInput,
          invert,
          borderWidthInput,
        );
      } else {
        curvedOptions = parseCurvedLithophaneParams(
          shape,
          widthInput,
          minThicknessInput,
          maxThicknessInput,
          invert,
          borderWidthInput,
          arcDegrees,
        );
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Invalid lithophane parameters.');
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;
    setError('');
    setSubmitting(true);

    try {
      const bytes = await fetchBytes(props.image.url, controller.signal);
      if (controller.signal.aborted) {
        return;
      }
      const sourceBlob = new Blob([bytes.slice()], { type: props.image.mimeType });
      if (flatParams !== null) {
        await handleFlatSubmit(flatParams, sourceBlob, controller.signal);
      } else if (curvedOptions !== null) {
        await handleCurvedSubmit(curvedOptions, sourceBlob, controller.signal);
      }
      if (!controller.signal.aborted) {
        onClose();
      }
    } catch (caught) {
      if (controller.signal.aborted) {
        return;
      }
      if (caught instanceof ApiError) {
        setError(getApiErrorMessage(caught));
      } else if (caught instanceof Error) {
        setError(caught.message);
      } else {
        setError('Unable to generate lithophane.');
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (!controller.signal.aborted) {
        setSubmitting(false);
      }
    }
  }

  const estimatedSize = formatEstimatedSize(
    props.image,
    shape,
    widthInput,
    borderWidthInput,
    maxThicknessInput,
    arcDegrees,
  );
  const widthLabel = shape === 'cylinder' ? 'Circumference (mm)' : 'Width (mm)';

  return (
    <div className="lithophane-modal-backdrop" role="presentation">
      <div
        className="lithophane-modal card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lithophane-form-title"
      >
        <header className="lithophane-modal-head">
          <div>
            <h2 id="lithophane-form-title" className="lithophane-modal-title">
              Generate Lithophane
            </h2>
            <p className="lithophane-modal-sub muted">
              Source: {props.image.originalFilename} ({props.image.width} × {props.image.height} px)
            </p>
          </div>
          <button
            type="button"
            className="btn btn-ghost lithophane-modal-close"
            onClick={onClose}
            disabled={submitting}
            aria-label="Close lithophane form"
          >
            ×
          </button>
        </header>

        <div className="lithophane-source-preview">
          <img
            src={props.image.url}
            alt={props.image.originalFilename}
            className="lithophane-source-thumb"
          />
          <div className="lithophane-source-info">
            <p className="field-hint">{getSourceHint(shape)}</p>
            {estimatedSize.length > 0 && (
              <p className="lithophane-estimate">{estimatedSize}</p>
            )}
          </div>
        </div>

        <ErrorBanner message={error} />

        <form className="lithophane-form" onSubmit={handleSubmit} noValidate>
          <div className="field">
            <span className="field-label">Shape</span>
            <div className="lithophane-shape-group" role="group" aria-label="Lithophane shape">
              <button
                type="button"
                className={`lithophane-shape-btn${shape === 'flat' ? ' lithophane-shape-btn-active' : ''}`}
                onClick={() => setShape('flat')}
                aria-pressed={shape === 'flat'}
                disabled={submitting}
              >
                Flat Plate
              </button>
              <button
                type="button"
                className={`lithophane-shape-btn${shape === 'arc' ? ' lithophane-shape-btn-active' : ''}`}
                onClick={() => setShape('arc')}
                aria-pressed={shape === 'arc'}
                disabled={submitting}
              >
                Curved Arc
              </button>
              <button
                type="button"
                className={`lithophane-shape-btn${shape === 'cylinder' ? ' lithophane-shape-btn-active' : ''}`}
                onClick={() => setShape('cylinder')}
                aria-pressed={shape === 'cylinder'}
                disabled={submitting}
              >
                360° Cylinder
              </button>
            </div>
          </div>

          {shape === 'arc' && (
            <label className="field lithophane-slider-field">
              <span className="lithophane-slider-head">
                <span className="field-label">Arc angle (°)</span>
                <span className="lithophane-slider-value">{arcDegrees}°</span>
              </span>
              <input
                type="range"
                className="lithophane-range"
                min={MIN_ARC_DEGREES}
                max={MAX_ARC_DEGREES}
                step={5}
                value={arcDegrees}
                onChange={(event) => setArcDegrees(Number(event.target.value))}
                disabled={submitting}
              />
            </label>
          )}

          <div className="lithophane-grid">
            <label className="field">
              <span className="field-label">{widthLabel}</span>
              <input
                className="text-input"
                type="number"
                min={shape === 'flat' ? '1' : String(CURVED_MIN_WIDTH_MM)}
                max={shape === 'flat' ? undefined : String(CURVED_MAX_WIDTH_MM)}
                step="1"
                value={widthInput}
                onChange={(event) => setWidthInput(event.target.value)}
                disabled={submitting}
                required
              />
            </label>

            <label className="field">
              <span className="field-label">Border width (mm)</span>
              <input
                className="text-input"
                type="number"
                min="0"
                max={shape === 'flat' ? undefined : String(CURVED_MAX_BORDER_MM)}
                step="0.5"
                value={borderWidthInput}
                onChange={(event) => setBorderWidthInput(event.target.value)}
                disabled={submitting}
                required
              />
            </label>

            <label className="field">
              <span className="field-label">Min thickness (mm)</span>
              <input
                className="text-input"
                type="number"
                min={shape === 'flat' ? '0.1' : String(CURVED_MIN_THICKNESS_MM)}
                step="0.1"
                value={minThicknessInput}
                onChange={(event) => setMinThicknessInput(event.target.value)}
                disabled={submitting}
                required
              />
            </label>

            <label className="field">
              <span className="field-label">Max thickness (mm)</span>
              <input
                className="text-input"
                type="number"
                min="0.2"
                max={shape === 'flat' ? undefined : String(CURVED_MAX_THICKNESS_MM)}
                step="0.1"
                value={maxThicknessInput}
                onChange={(event) => setMaxThicknessInput(event.target.value)}
                disabled={submitting}
                required
              />
            </label>
          </div>

          <label className="lithophane-checkbox">
            <input
              type="checkbox"
              checked={invert}
              onChange={(event) => setInvert(event.target.checked)}
              disabled={submitting}
            />
            <span>Invert heightmap (dark areas print thicker, white prints thinnest)</span>
          </label>

          <footer className="lithophane-modal-foot">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={onClose}
              disabled={submitting}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={submitting}>
              {submitting ? 'Generating…' : 'Generate Lithophane'}
            </button>
          </footer>
        </form>
      </div>
    </div>
  );
}
