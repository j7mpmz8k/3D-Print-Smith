import { useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { ImageMeta } from '../api/imagesApi';
import { formatActionError } from '../api/httpClient';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import { buildDerivedFilename } from '../lib/imageUtils';
import { ImageCanvasSession } from '../lib/imageCanvasSession';
import type {
  CanvasDimensions,
  CropRect,
  DrawBrushColor,
  ImageAdjustments,
} from '../lib/imageCanvasSession';
import ErrorBanner from './ErrorBanner';
import './ImageEditor.css';

interface ImageEditorProps {
  image: ImageMeta;
  onSaveNewImage: (blob: Blob, filename: string, derivedFromImageId: number) => Promise<void>;
  onClose: () => void;
}

type EditorToolMode = 'erase' | 'wand' | 'draw' | 'crop';
type ActiveStroke = 'none' | 'erase' | 'draw';

interface Point {
  x: number;
  y: number;
}

const DEFAULT_TOOL_MODE: EditorToolMode = 'erase';

const DEFAULT_ADJUSTMENTS: ImageAdjustments = {
  brightness: 0,
  contrast: 0,
  invert: false,
  grayscale: false,
};

function createDefaultAdjustments(): ImageAdjustments {
  return {
    brightness: DEFAULT_ADJUSTMENTS.brightness,
    contrast: DEFAULT_ADJUSTMENTS.contrast,
    invert: DEFAULT_ADJUSTMENTS.invert,
    grayscale: DEFAULT_ADJUSTMENTS.grayscale,
  };
}

function toCanvasPoint(event: ReactPointerEvent<HTMLCanvasElement>, canvas: HTMLCanvasElement): Point {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return { x: 0, y: 0 };
  }
  const rawX = ((event.clientX - rect.left) * canvas.width) / rect.width;
  const rawY = ((event.clientY - rect.top) * canvas.height) / rect.height;
  const maxX = Math.max(0, canvas.width - 1e-6);
  const maxY = Math.max(0, canvas.height - 1e-6);
  return {
    x: Math.max(0, Math.min(maxX, rawX)),
    y: Math.max(0, Math.min(maxY, rawY)),
  };
}

function normalizeCropRect(
  start: Point,
  end: Point,
  maxWidth: number,
  maxHeight: number,
): CropRect | null {
  const left = Math.max(0, Math.min(maxWidth, Math.round(Math.min(start.x, end.x))));
  const top = Math.max(0, Math.min(maxHeight, Math.round(Math.min(start.y, end.y))));
  const right = Math.max(0, Math.min(maxWidth, Math.round(Math.max(start.x, end.x))));
  const bottom = Math.max(0, Math.min(maxHeight, Math.round(Math.max(start.y, end.y))));
  const width = right - left;
  const height = bottom - top;
  if (width < 1 || height < 1) {
    return null;
  }
  return { x: left, y: top, width, height };
}

export default function ImageEditor(props: ImageEditorProps) {
  const onClose = props.onClose;
  const [mode, setMode] = useState<EditorToolMode>(DEFAULT_TOOL_MODE);
  const [brushSize, setBrushSize] = useState(24);
  const [wandTolerance, setWandTolerance] = useState(32);
  const [drawColor, setDrawColor] = useState<DrawBrushColor>('#000000');
  const [adjustments, setAdjustments] = useState<ImageAdjustments>(createDefaultAdjustments);
  const [canUndo, setCanUndo] = useState(false);
  const [dimensions, setDimensions] = useState<CanvasDimensions>({
    width: props.image.width,
    height: props.image.height,
  });
  const [cropRect, setCropRect] = useState<CropRect | null>(null);
  const [imageLoading, setImageLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const sessionRef = useRef<ImageCanvasSession | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const activeStrokeRef = useRef<ActiveStroke>('none');
  const cropStartRef = useRef<Point | null>(null);

  useModalFocusTrap(dialogRef);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function renderSessionCanvas(): void {
    const session = sessionRef.current;
    const canvas = canvasRef.current;
    if (session === null || canvas === null) {
      return;
    }
    const dims = session.getDimensions();
    if (canvas.width !== dims.width || canvas.height !== dims.height) {
      canvas.width = dims.width;
      canvas.height = dims.height;
    }
    session.renderToCanvas(canvas);
  }

  useEffect(() => {
    let cancelled = false;
    sessionRef.current = null;
    activeStrokeRef.current = 'none';
    cropStartRef.current = null;
    setImageLoading(true);
    setError('');
    setCanUndo(false);
    setCropRect(null);
    setAdjustments(createDefaultAdjustments());
    setDimensions({ width: props.image.width, height: props.image.height });

    const img = new Image();
    img.onload = () => {
      if (cancelled) {
        return;
      }
      try {
        const session = new ImageCanvasSession(img);
        sessionRef.current = session;
        setDimensions(session.getDimensions());
        setCanUndo(false);
        setImageLoading(false);
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : 'Unable to initialize image editor.');
        setImageLoading(false);
      }
    };
    img.onerror = () => {
      if (cancelled) {
        return;
      }
      setError('Failed to load image for editing.');
      setImageLoading(false);
    };
    img.src = props.image.url;

    return () => {
      cancelled = true;
      img.onload = null;
      img.onerror = null;
      img.src = '';
      if (sessionRef.current !== null) {
        sessionRef.current.dispose();
        sessionRef.current = null;
      }
      const canvas = canvasRef.current;
      if (canvas !== null) {
        canvas.width = 0;
        canvas.height = 0;
      }
    };
  }, [props.image.imageId, props.image.url, props.image.width, props.image.height]);

  useEffect(() => {
    if (!imageLoading) {
      renderSessionCanvas();
    }
  }, [imageLoading, dimensions, adjustments]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape' || saving) {
        return;
      }
      if (mode === 'crop' || cropRect !== null) {
        event.preventDefault();
        event.stopPropagation();
        cropStartRef.current = null;
        setCropRect(null);
        setMode(DEFAULT_TOOL_MODE);
        return;
      }
      onClose();
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [saving, mode, cropRect, onClose]);

  function handleCancelCrop(): void {
    if (saving) {
      return;
    }
    cropStartRef.current = null;
    setCropRect(null);
    setMode(DEFAULT_TOOL_MODE);
  }

  function handleModeChange(nextMode: EditorToolMode): void {
    activeStrokeRef.current = 'none';
    cropStartRef.current = null;
    const session = sessionRef.current;
    if (session !== null) {
      session.endEraseStroke();
      session.endDrawStroke();
    }
    if (nextMode === 'crop' && mode === 'crop') {
      setCropRect(null);
      setMode(DEFAULT_TOOL_MODE);
      return;
    }
    if (nextMode !== 'crop') {
      setCropRect(null);
    }
    setMode(nextMode);
  }

  function updateAdjustments(next: ImageAdjustments): void {
    const session = sessionRef.current;
    if (session !== null) {
      session.setAdjustments(next);
    }
    setAdjustments(next);
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLCanvasElement>): void {
    const session = sessionRef.current;
    const canvas = canvasRef.current;
    if (session === null || canvas === null || imageLoading || saving) {
      return;
    }
    if (event.button !== 0) {
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = toCanvasPoint(event, canvas);

    switch (mode) {
      case 'erase': {
        activeStrokeRef.current = 'erase';
        session.beginEraseStroke(point.x, point.y, brushSize / 2);
        setCanUndo(session.canUndo());
        renderSessionCanvas();
        return;
      }
      case 'draw': {
        activeStrokeRef.current = 'draw';
        session.beginDrawStroke(point.x, point.y, brushSize / 2, drawColor);
        setCanUndo(session.canUndo());
        renderSessionCanvas();
        return;
      }
      case 'wand': {
        const erased = session.magicWandErase(point.x, point.y, wandTolerance);
        if (erased) {
          setCanUndo(session.canUndo());
          renderSessionCanvas();
        }
        return;
      }
      case 'crop': {
        cropStartRef.current = point;
        setCropRect(null);
        return;
      }
    }
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLCanvasElement>): void {
    const session = sessionRef.current;
    const canvas = canvasRef.current;
    if (session === null || canvas === null || imageLoading || saving) {
      return;
    }
    const point = toCanvasPoint(event, canvas);

    switch (mode) {
      case 'erase': {
        if (activeStrokeRef.current !== 'erase') {
          return;
        }
        session.continueEraseStroke(point.x, point.y, brushSize / 2);
        renderSessionCanvas();
        return;
      }
      case 'draw': {
        if (activeStrokeRef.current !== 'draw') {
          return;
        }
        session.continueDrawStroke(point.x, point.y, brushSize / 2, drawColor);
        renderSessionCanvas();
        return;
      }
      case 'wand': {
        return;
      }
      case 'crop': {
        const start = cropStartRef.current;
        if (start === null) {
          return;
        }
        const dims = session.getDimensions();
        setCropRect(normalizeCropRect(start, point, dims.width, dims.height));
        return;
      }
    }
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLCanvasElement>): void {
    const session = sessionRef.current;
    const canvas = canvasRef.current;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (session === null || canvas === null) {
      activeStrokeRef.current = 'none';
      cropStartRef.current = null;
      return;
    }

    switch (mode) {
      case 'erase': {
        if (activeStrokeRef.current === 'erase') {
          activeStrokeRef.current = 'none';
          session.endEraseStroke();
          setCanUndo(session.canUndo());
          renderSessionCanvas();
        }
        return;
      }
      case 'draw': {
        if (activeStrokeRef.current === 'draw') {
          activeStrokeRef.current = 'none';
          session.endDrawStroke();
          setCanUndo(session.canUndo());
          renderSessionCanvas();
        }
        return;
      }
      case 'wand': {
        return;
      }
      case 'crop': {
        const start = cropStartRef.current;
        cropStartRef.current = null;
        if (start !== null) {
          const dims = session.getDimensions();
          const point = toCanvasPoint(event, canvas);
          setCropRect(normalizeCropRect(start, point, dims.width, dims.height));
        }
        return;
      }
    }
  }

  function handleUndo(): void {
    const session = sessionRef.current;
    if (session === null || saving) {
      return;
    }
    if (!session.undo()) {
      return;
    }
    setCropRect(null);
    setDimensions(session.getDimensions());
    setCanUndo(session.canUndo());
    renderSessionCanvas();
  }

  function handleApplyCrop(): void {
    const session = sessionRef.current;
    if (session === null || cropRect === null || saving) {
      return;
    }
    try {
      session.applyCrop(cropRect);
      setCropRect(null);
      setDimensions(session.getDimensions());
      setCanUndo(session.canUndo());
      setError('');
      renderSessionCanvas();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Unable to apply crop.');
    }
  }

  function handleReset(): void {
    const session = sessionRef.current;
    if (session === null || saving) {
      return;
    }
    activeStrokeRef.current = 'none';
    cropStartRef.current = null;
    session.reset();
    setCropRect(null);
    setAdjustments(createDefaultAdjustments());
    setDimensions(session.getDimensions());
    setCanUndo(false);
    setError('');
    renderSessionCanvas();
  }

  async function handleSave(): Promise<void> {
    const session = sessionRef.current;
    if (session === null || imageLoading || saving) {
      return;
    }
    setSaving(true);
    setError('');
    try {
      const pngBlob = await session.exportPngBlob();
      const filename = buildDerivedFilename(props.image.originalFilename, '-edited');
      await props.onSaveNewImage(pngBlob, filename, props.image.imageId);
      if (mountedRef.current) {
        onClose();
      }
    } catch (caught) {
      if (mountedRef.current) {
        setError(formatActionError(caught, 'Unable to save edited image.'));
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }

  const hasReadyCanvas = !imageLoading && sessionRef.current !== null;
  let cropOverlayStyle = undefined;
  if (mode === 'crop' && cropRect !== null && dimensions.width > 0 && dimensions.height > 0) {
    cropOverlayStyle = {
      left: `${(cropRect.x / dimensions.width) * 100}%`,
      top: `${(cropRect.y / dimensions.height) * 100}%`,
      width: `${(cropRect.width / dimensions.width) * 100}%`,
      height: `${(cropRect.height / dimensions.height) * 100}%`,
    };
  }

  return (
    <div className="editor-modal-backdrop" role="presentation">
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="editor-modal card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="image-editor-title"
      >
        <header className="editor-modal-head">
          <div>
            <h2 id="image-editor-title" className="editor-modal-title">
              Edit Image
            </h2>
            <p className="editor-modal-sub muted">
              {props.image.originalFilename} · {dimensions.width} × {dimensions.height} px
            </p>
          </div>
          <button
            type="button"
            className="btn btn-ghost editor-modal-close"
            onClick={onClose}
            disabled={saving}
            aria-label="Close image editor"
          >
            ×
          </button>
        </header>

        <ErrorBanner message={error} />

        <div className="image-editor-body">
          <div className="image-editor-stage">
            {imageLoading && <p className="muted">Loading image…</p>}
            {!imageLoading && sessionRef.current === null && (
              <p className="muted">Unable to display image.</p>
            )}
            <div
              className="image-editor-canvas-frame"
              style={{ display: hasReadyCanvas ? 'inline-block' : 'none' }}
            >
              <canvas
                ref={canvasRef}
                className="image-editor-canvas"
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
              />
              {cropOverlayStyle !== undefined && (
                <div className="image-editor-crop-overlay" style={cropOverlayStyle} />
              )}
            </div>
          </div>

          <aside className="image-editor-controls" aria-label="Image editing tools">
            <div className="image-editor-section">
              <span className="field-label">Tool</span>
              <div className="image-editor-mode-toggle" role="group" aria-label="Editing tool">
                <button
                  type="button"
                  className={`btn ${mode === 'erase' ? 'btn-primary' : 'btn-ghost'}`}
                  aria-pressed={mode === 'erase'}
                  onClick={() => handleModeChange('erase')}
                  disabled={saving}
                >
                  Eraser
                </button>
                <button
                  type="button"
                  className={`btn ${mode === 'wand' ? 'btn-primary' : 'btn-ghost'}`}
                  aria-pressed={mode === 'wand'}
                  onClick={() => handleModeChange('wand')}
                  disabled={saving}
                >
                  Bg Remove
                </button>
                <button
                  type="button"
                  className={`btn ${mode === 'draw' ? 'btn-primary' : 'btn-ghost'}`}
                  aria-pressed={mode === 'draw'}
                  onClick={() => handleModeChange('draw')}
                  disabled={saving}
                >
                  Draw
                </button>
                <button
                  type="button"
                  className={`btn ${mode === 'crop' ? 'btn-primary' : 'btn-ghost'}`}
                  aria-pressed={mode === 'crop'}
                  onClick={() => handleModeChange('crop')}
                  disabled={saving}
                >
                  Crop
                </button>
              </div>
            </div>

            <div className="image-editor-section">
              {(mode === 'erase' || mode === 'draw') && (
                <label className="field">
                  <span className="image-editor-slider-head">
                    <span className="field-label">Brush size</span>
                    <span className="image-editor-readout muted">{brushSize} px</span>
                  </span>
                  <input
                    className="editor-range"
                    type="range"
                    min={4}
                    max={80}
                    value={brushSize}
                    onChange={(event) => setBrushSize(Number(event.target.value))}
                    disabled={!hasReadyCanvas || saving}
                  />
                </label>
              )}

              {mode === 'erase' && (
                <p className="field-hint">
                  Erased areas flatten to white in lithophanes (minimum thickness).
                </p>
              )}

              {mode === 'wand' && (
                <>
                  <label className="field">
                    <span className="image-editor-slider-head">
                      <span className="field-label">Tolerance</span>
                      <span className="image-editor-readout muted">{wandTolerance}</span>
                    </span>
                    <input
                      className="editor-range"
                      type="range"
                      min={5}
                      max={100}
                      value={wandTolerance}
                      onChange={(event) => setWandTolerance(Number(event.target.value))}
                      disabled={!hasReadyCanvas || saving}
                    />
                  </label>
                  <p className="field-hint">
                    Click any background region to remove matching pixels.
                  </p>
                </>
              )}

              {mode === 'draw' && (
                <>
                  <div className="field">
                    <span className="field-label">Color</span>
                    <div className="image-editor-swatch-row" role="group" aria-label="Draw color">
                      <button
                        type="button"
                        className={`btn image-editor-swatch-btn ${drawColor === '#000000' ? 'btn-primary' : 'btn-ghost'}`}
                        onClick={() => setDrawColor('#000000')}
                        disabled={!hasReadyCanvas || saving}
                        aria-pressed={drawColor === '#000000'}
                      >
                        <span className="image-editor-swatch image-editor-swatch-black" aria-hidden="true" />
                        Black
                      </button>
                      <button
                        type="button"
                        className={`btn image-editor-swatch-btn ${drawColor === '#ffffff' ? 'btn-primary' : 'btn-ghost'}`}
                        onClick={() => setDrawColor('#ffffff')}
                        disabled={!hasReadyCanvas || saving}
                        aria-pressed={drawColor === '#ffffff'}
                      >
                        <span className="image-editor-swatch image-editor-swatch-white" aria-hidden="true" />
                        White
                      </button>
                    </div>
                  </div>
                  <p className="field-hint">
                    Draw black or white strokes directly onto the image.
                  </p>
                </>
              )}

              {mode === 'crop' && (
                <>
                  <p className="field-hint">
                    {cropRect === null
                      ? 'Drag a rectangle on the image to crop.'
                      : `Selection: ${cropRect.width} × ${cropRect.height} px`}
                  </p>
                  <div className="image-editor-crop-actions">
                    <button
                      type="button"
                      className="btn btn-primary image-editor-crop-apply"
                      onClick={handleApplyCrop}
                      disabled={cropRect === null || !hasReadyCanvas || saving}
                    >
                      Apply Crop
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost image-editor-crop-cancel"
                      onClick={handleCancelCrop}
                      disabled={saving}
                    >
                      Cancel Crop
                    </button>
                  </div>
                </>
              )}

              <button
                type="button"
                className="btn btn-ghost"
                onClick={handleUndo}
                disabled={!canUndo || !hasReadyCanvas || saving}
              >
                Undo
              </button>
            </div>

            <div className="image-editor-section">
              <span className="field-label">Adjustments</span>
              <label className="field">
                <span className="image-editor-slider-head">
                  <span className="image-editor-sub-label">Brightness</span>
                  <span className="image-editor-readout muted">{adjustments.brightness}</span>
                </span>
                <input
                  className="editor-range"
                  type="range"
                  min={-100}
                  max={100}
                  value={adjustments.brightness}
                  onChange={(event) =>
                    updateAdjustments({
                      ...adjustments,
                      brightness: Number(event.target.value),
                    })
                  }
                  disabled={!hasReadyCanvas || saving}
                />
              </label>
              <label className="field">
                <span className="image-editor-slider-head">
                  <span className="image-editor-sub-label">Contrast</span>
                  <span className="image-editor-readout muted">{adjustments.contrast}</span>
                </span>
                <input
                  className="editor-range"
                  type="range"
                  min={-100}
                  max={100}
                  value={adjustments.contrast}
                  onChange={(event) =>
                    updateAdjustments({
                      ...adjustments,
                      contrast: Number(event.target.value),
                    })
                  }
                  disabled={!hasReadyCanvas || saving}
                />
              </label>
              <label className="editor-checkbox">
                <input
                  type="checkbox"
                  checked={adjustments.invert}
                  onChange={(event) =>
                    updateAdjustments({
                      ...adjustments,
                      invert: event.target.checked,
                    })
                  }
                  disabled={!hasReadyCanvas || saving}
                />
                <span>Invert colors</span>
              </label>
              <label className="editor-checkbox">
                <input
                  type="checkbox"
                  checked={adjustments.grayscale}
                  onChange={(event) =>
                    updateAdjustments({
                      ...adjustments,
                      grayscale: event.target.checked,
                    })
                  }
                  disabled={!hasReadyCanvas || saving}
                />
                <span>Grayscale</span>
              </label>
            </div>
          </aside>
        </div>

        <footer className="editor-modal-foot">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={handleReset}
            disabled={!hasReadyCanvas || saving}
          >
            Reset
          </button>
          <div className="editor-modal-foot-right">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={onClose}
              disabled={saving}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleSave}
              disabled={!hasReadyCanvas || saving}
            >
              {saving ? 'Saving…' : 'Save as new image'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
