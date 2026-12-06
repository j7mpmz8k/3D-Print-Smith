import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { ImageMeta } from '../api/imagesApi';
import { ApiError, fetchBytes, getApiErrorMessage } from '../api/httpClient';
import { prepareLithophaneImage } from '../lib/imageUtils';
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
  onSaveLithophaneVersion: (scadCode: string, prompt: string) => Promise<void>;
  onClose: () => void;
}

function buildLithophaneFilename(originalFilename: string): string {
  const trimmed = originalFilename.trim();
  const dotIndex = trimmed.lastIndexOf('.');
  const stem = dotIndex > 0 ? trimmed.slice(0, dotIndex) : trimmed;
  const safeStem = stem.length > 0 ? stem : 'image';
  return `${safeStem}-lithophane.png`;
}

function formatDimension(value: number): string {
  return Number(value.toFixed(1)).toString();
}

function parseLithophaneParams(
  widthInput: string,
  minInput: string,
  maxInput: string,
  invert: boolean,
  borderInput: string,
): LithophaneParams {
  const widthMm = Number(widthInput);
  const minThicknessMm = Number(minInput);
  const maxThicknessMm = Number(maxInput);
  const borderWidthMm = Number(borderInput);

  if (!Number.isFinite(widthMm) || widthMm <= 0) {
    throw new Error('Width must be greater than 0 mm.');
  }
  if (!Number.isFinite(minThicknessMm) || minThicknessMm <= 0) {
    throw new Error('Minimum thickness must be greater than 0 mm.');
  }
  if (!Number.isFinite(maxThicknessMm) || maxThicknessMm <= minThicknessMm) {
    throw new Error('Maximum thickness must be greater than minimum thickness.');
  }
  if (!Number.isFinite(borderWidthMm) || borderWidthMm < 0) {
    throw new Error('Border width must be 0 mm or greater.');
  }

  return {
    widthMm,
    minThicknessMm,
    maxThicknessMm,
    invert,
    borderWidthMm,
  };
}

function formatEstimatedSize(
  image: ImageMeta,
  widthInput: string,
  borderInput: string,
): string {
  const widthMm = Number(widthInput);
  const borderMm = Number(borderInput);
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
  const depthMm = (widthMm * (image.height - 1)) / (image.width - 1);
  const totalWidth = widthMm + 2 * borderMm;
  const totalDepth = depthMm + 2 * borderMm;
  return `Estimated footprint: ${formatDimension(totalWidth)} × ${formatDimension(totalDepth)} mm`;
}

export default function LithophaneForm(props: LithophaneFormProps) {
  const onClose = props.onClose;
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

  async function handleSubmit(formEvent: FormEvent<HTMLFormElement>): Promise<void> {
    formEvent.preventDefault();
    if (submitting) {
      return;
    }

    let params: LithophaneParams;
    try {
      params = parseLithophaneParams(
        widthInput,
        minThicknessInput,
        maxThicknessInput,
        invert,
        borderWidthInput,
      );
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
      const sourceBlob = new Blob([bytes.slice()], { type: props.image.mimeType });
      const prepared = await prepareLithophaneImage(sourceBlob, 300);
      if (controller.signal.aborted) {
        return;
      }

      const filename = buildLithophaneFilename(props.image.originalFilename);
      const uploaded = await props.onUploadImage(
        prepared.pngBlob,
        filename,
        props.image.imageId,
      );
      if (controller.signal.aborted) {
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

  const estimatedSize = formatEstimatedSize(props.image, widthInput, borderWidthInput);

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
            <p className="field-hint">
              Image is converted to grayscale, flattened onto white, and capped at 300 px for fast
              3D rendering.
            </p>
            {estimatedSize.length > 0 && (
              <p className="lithophane-estimate">{estimatedSize}</p>
            )}
          </div>
        </div>

        <ErrorBanner message={error} />

        <form className="lithophane-form" onSubmit={handleSubmit} noValidate>
          <div className="lithophane-grid">
            <label className="field">
              <span className="field-label">Width (mm)</span>
              <input
                className="text-input"
                type="number"
                min="1"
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
                min="0.1"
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
