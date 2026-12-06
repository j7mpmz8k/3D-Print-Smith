import { useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { Link } from 'react-router-dom';
import { Canvas, useThree } from '@react-three/fiber';
import { Grid, OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { ApiError, getApiErrorMessage } from '../api/httpClient';
import { useOpenScad } from '../hooks/useOpenScad';
import { downloadStl } from '../lib/stlDownload';
import ErrorBanner from './ErrorBanner';
import './ModelPreview.css';

interface ModelPreviewProps {
  scadCode: string;
  downloadFileName: string;
  // Version whose thumbnail may be captured, or null when no capture is
  // wanted (non-owners, versions that already have one, exhausted attempts).
  thumbnailVersionId: number | null;
  onThumbnailCaptured: ((versionId: number, pngBlob: Blob) => void) | null;
  onFixWithAi: ((compileError: string) => Promise<void>) | null;
  aiGenerating: boolean;
}

interface DimensionsMm {
  x: number;
  y: number;
  z: number;
}

interface ParsedModel {
  geometry: THREE.BufferGeometry;
  dimensions: DimensionsMm;
}

interface ParseOutcome {
  model: ParsedModel | null;
  error: string | null;
}

// Snapshot of the last compile that finished successfully: the STL bytes plus
// the download filename that was current at that moment. Keeping the name
// paired with the mesh is what guarantees a downloaded STL can never carry a
// newer version's filename than the geometry it contains.
interface SuccessfulRender {
  fileName: string;
  stl: ArrayBuffer;
}

function parseAndCenterStl(stl: ArrayBuffer): ParsedModel {
  const loader = new STLLoader();
  const geometry = loader.parse(stl);
  geometry.computeBoundingBox();

  const box = geometry.boundingBox;
  if (box === null || box.isEmpty()) {
    return {
      geometry,
      dimensions: { x: 0, y: 0, z: 0 },
    };
  }

  const sizeX = Math.max(0, box.max.x - box.min.x);
  const sizeY = Math.max(0, box.max.y - box.min.y);
  const sizeZ = Math.max(0, box.max.z - box.min.z);

  const centerX = (box.min.x + box.max.x) / 2;
  const centerY = (box.min.y + box.max.y) / 2;
  geometry.translate(-centerX, -centerY, -box.min.z);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  if (!geometry.getAttribute('normal')) {
    geometry.computeVertexNormals();
  }

  return {
    geometry,
    dimensions: { x: sizeX, y: sizeY, z: sizeZ },
  };
}

function formatMm(value: number): string {
  return value.toFixed(1);
}

function isAbortError(caught: unknown): boolean {
  if (caught instanceof DOMException) {
    return caught.name === 'AbortError';
  }
  return caught instanceof Error && caught.name === 'AbortError';
}

function needsAiSettingsLink(caught: unknown): boolean {
  if (!(caught instanceof ApiError)) {
    return false;
  }
  if (caught.status === 400 && caught.message.toLowerCase().includes('settings')) {
    return true;
  }
  return caught.status === 502 && /status (401|403)\b/.test(caught.message);
}

interface SceneProps {
  model: ParsedModel | null;
  wireframe: boolean;
  resetViewTick: number;
  captureVersionId: number | null;
  onThumbnailCaptured: ((versionId: number, pngBlob: Blob) => void) | null;
}

// Thumbnail snapshots are downscaled onto an offscreen 2D canvas so uploads
// stay tiny regardless of the preview viewport's resolution.
const MAX_THUMBNAIL_WIDTH = 640;
const MAX_THUMBNAIL_HEIGHT = 480;
const BUILD_PLATE_MM = 220;

function PreviewScene(props: SceneProps) {
  const controlsRef = useRef<ComponentRef<typeof OrbitControls> | null>(null);
  const camera = useThree().camera;
  const gl = useThree().gl;
  const model = props.model;
  const resetViewTick = props.resetViewTick;
  const captureVersionId = props.captureVersionId;
  // Read at paint time through a ref so a parent-created handler changing
  // identity on every render never re-triggers the capture effect.
  const thumbnailCallbackRef = useRef(props.onThumbnailCaptured);
  thumbnailCallbackRef.current = props.onThumbnailCaptured;
  // The (mesh, version) pair whose snapshot has actually been taken. Deduping
  // on the pair — not the mesh alone — is what lets an identical-code restore
  // (same STL bytes, new version id) still capture its own thumbnail, while
  // blocking double uploads of the very same render.
  const capturedModelRef = useRef<ParsedModel | null>(null);
  const capturedVersionIdRef = useRef<number | null>(null);

  useEffect(() => {
    if (model === null) {
      return;
    }

    const { x, y, z } = model.dimensions;
    const maxDim = Math.max(x, y, z, 20);
    const distance = maxDim * 1.65;
    const targetY = z / 2;

    camera.position.set(distance * 0.8, targetY + distance * 0.6, distance * 0.85);
    camera.lookAt(0, targetY, 0);
    camera.updateProjectionMatrix();

    const controls = controlsRef.current;
    if (controls !== null) {
      controls.target.set(0, targetY, 0);
      controls.update();
    }
  }, [model, camera, resetViewTick]);

  // After a new model is on screen, wait two painted frames (the camera effect
  // above frames the mesh first), then snapshot the preserved drawing buffer.
  // The effect is keyed on the capture version too: a mesh may only be snapped
  // for the exact version the parent authorized, and any authorization change
  // (including revocation to null) cancels the pending snapshot — so Version
  // A's mesh can never be uploaded for Version B. Fires at most once per
  // (model, version) pair and never surfaces failures.
  useEffect(() => {
    if (model === null || captureVersionId === null) {
      return;
    }
    // Narrowed snapshot of the authorized version for this effect run; every
    // capture decision and the upload callback below use this closure value,
    // never a mutable ref that could already point at a newer version.
    const targetVersionId = captureVersionId;

    let cancelled = false;
    let innerFrameId = 0;

    function captureThumbnail(): void {
      if (cancelled) {
        return;
      }
      if (
        capturedModelRef.current === model
        && capturedVersionIdRef.current === targetVersionId
      ) {
        return;
      }
      capturedModelRef.current = model;
      capturedVersionIdRef.current = targetVersionId;
      const callback = thumbnailCallbackRef.current;
      if (callback === null) {
        return;
      }
      try {
        const source = gl.domElement;
        const scale = Math.min(
          MAX_THUMBNAIL_WIDTH / source.width,
          MAX_THUMBNAIL_HEIGHT / source.height,
          1,
        );
        const thumbnailWidth = Math.max(1, Math.round(source.width * scale));
        const thumbnailHeight = Math.max(1, Math.round(source.height * scale));
        const offscreen = document.createElement('canvas');
        offscreen.width = thumbnailWidth;
        offscreen.height = thumbnailHeight;
        const context = offscreen.getContext('2d');
        if (context === null) {
          return;
        }
        context.drawImage(source, 0, 0, thumbnailWidth, thumbnailHeight);
        offscreen.toBlob((blob) => {
          if (!cancelled && blob !== null) {
            callback(targetVersionId, blob);
          }
        }, 'image/png');
      } catch {
        // Snapshotting is best-effort: a tainted or lost canvas must never
        // crash the preview or show an error.
      }
    }

    const outerFrameId = requestAnimationFrame(() => {
      innerFrameId = requestAnimationFrame(captureThumbnail);
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(outerFrameId);
      cancelAnimationFrame(innerFrameId);
    };
  }, [model, gl, captureVersionId]);

  return (
    <>
      <color attach="background" args={['#f4f1ea']} />
      <ambientLight intensity={0.65} />
      <directionalLight position={[120, 180, 140]} intensity={1.05} />
      <directionalLight position={[-100, 80, -120]} intensity={0.45} />
      <Grid
        args={[220, 220]}
        position={[0, 0, 0]}
        cellSize={10}
        cellThickness={0.6}
        cellColor="#c9bda6"
        sectionSize={50}
        sectionThickness={1.1}
        sectionColor="#8f3f06"
        fadeDistance={420}
        fadeStrength={1}
      />
      {model !== null ? (
        <mesh geometry={model.geometry} rotation={[-Math.PI / 2, 0, 0]}>
          <meshStandardMaterial
            color="#c86414"
            roughness={0.45}
            metalness={0.08}
            wireframe={props.wireframe}
          />
        </mesh>
      ) : null}
      <OrbitControls ref={controlsRef} makeDefault enableDamping dampingFactor={0.08} />
    </>
  );
}

export default function ModelPreview(props: ModelPreviewProps) {
  const renderState = useOpenScad(props.scadCode);
  const [successfulRender, setSuccessfulRender] = useState<SuccessfulRender | null>(null);
  const [wireframe, setWireframe] = useState(false);
  const [resetViewTick, setResetViewTick] = useState(0);
  const [fixing, setFixing] = useState(false);
  const [fixError, setFixError] = useState('');
  const [showFixSettingsLink, setShowFixSettingsLink] = useState(false);

  const mountedRef = useRef(true);
  const scadCodeRef = useRef(props.scadCode);
  scadCodeRef.current = props.scadCode;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setFixError('');
    setShowFixSettingsLink(false);
  }, [props.scadCode, renderState.error]);

  // Record the filename together with the STL only when a compile succeeds, so
  // the download button can never export a stale mesh under a newer version's
  // name while a re-render is in flight or has just failed.
  useEffect(() => {
    if (renderState.status === 'success' && renderState.stl !== null) {
      setSuccessfulRender({ fileName: props.downloadFileName, stl: renderState.stl });
    }
  }, [props.downloadFileName, renderState.stl, renderState.status]);

  // STL bytes from the worker are trusted shape-wise but can still be corrupt;
  // a throwing loader must degrade to an error state, never crash the page.
  const parseOutcome = useMemo<ParseOutcome>(() => {
    if (renderState.stl === null) {
      return { model: null, error: null };
    }
    try {
      return { model: parseAndCenterStl(renderState.stl), error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'The model could not be displayed.';
      return { model: null, error: message };
    }
  }, [renderState.stl]);
  const parsedModel = parseOutcome.model;

  useEffect(() => {
    return () => {
      if (parsedModel !== null) {
        parsedModel.geometry.dispose();
      }
    };
  }, [parsedModel]);

  function handleDownload(): void {
    if (successfulRender === null) {
      return;
    }
    downloadStl(successfulRender.stl, successfulRender.fileName);
  }

  function handleResetView(): void {
    if (parsedModel === null) {
      return;
    }
    setResetViewTick((current) => current + 1);
  }

  function handleToggleWireframe(): void {
    if (parsedModel === null) {
      return;
    }
    setWireframe((current) => !current);
  }

  async function handleFixWithAi(): Promise<void> {
    if (
      fixing
      || props.aiGenerating
      || props.onFixWithAi === null
      || renderState.error === null
    ) {
      return;
    }

    const targetCode = props.scadCode;
    setFixing(true);
    setFixError('');
    setShowFixSettingsLink(false);

    try {
      await props.onFixWithAi(renderState.error);
    } catch (caught) {
      if (!mountedRef.current || scadCodeRef.current !== targetCode || isAbortError(caught)) {
        return;
      }
      setShowFixSettingsLink(needsAiSettingsLink(caught));
      setFixError(getApiErrorMessage(caught));
    } finally {
      if (mountedRef.current) {
        setFixing(false);
      }
    }
  }

  // While a new compile is rendering or has failed over a retained mesh, the
  // displayed geometry belongs to the previous version; say so instead of
  // silently presenting stale dimensions as the active model's.
  const showingPreviousMesh = renderState.status !== 'success' && parsedModel !== null;
  const exceedsBuildPlate =
    parsedModel !== null
    && (parsedModel.dimensions.x > BUILD_PLATE_MM || parsedModel.dimensions.y > BUILD_PLATE_MM);

  // A thumbnail may only be captured while the mesh on screen provably IS the
  // render of the version the parent wants captured: the compile succeeded for
  // exactly the current code, and both a target version and a handler exist.
  const canCaptureThumbnail =
    renderState.status === 'success'
    && renderState.renderedCode === props.scadCode
    && props.thumbnailVersionId !== null
    && props.onThumbnailCaptured !== null;

  return (
    <section className="model-preview" aria-label="3D model preview">
      <div className="model-preview-toolbar">
        <div className="model-preview-meta">
          <div className="model-preview-dimensions">
            {parsedModel !== null ? (
              <span>
                {formatMm(parsedModel.dimensions.x)} × {formatMm(parsedModel.dimensions.y)} ×{' '}
                {formatMm(parsedModel.dimensions.z)} mm
                {showingPreviousMesh ? ' (previous version)' : ''}
              </span>
            ) : (
              <span className="muted">No model rendered</span>
            )}
          </div>
          {exceedsBuildPlate ? (
            <span className="model-preview-plate-warning">Exceeds 220×220 mm plate</span>
          ) : null}
        </div>
        <div className="model-preview-actions">
          <button
            type="button"
            className="btn btn-ghost model-preview-control"
            disabled={parsedModel === null}
            onClick={handleResetView}
          >
            Reset View
          </button>
          <button
            type="button"
            className={
              wireframe
                ? 'btn btn-ghost model-preview-control model-preview-control-active'
                : 'btn btn-ghost model-preview-control'
            }
            aria-pressed={wireframe}
            disabled={parsedModel === null}
            onClick={handleToggleWireframe}
          >
            Wireframe
          </button>
          <button
            type="button"
            className="btn btn-primary model-preview-download"
            disabled={renderState.status !== 'success' || successfulRender === null}
            onClick={handleDownload}
          >
            Download STL
          </button>
        </div>
      </div>

      <div className="model-preview-viewport">
        <div className="model-preview-canvas-wrap">
          <Canvas
            gl={{ preserveDrawingBuffer: true, antialias: true }}
            camera={{ position: [90, 70, 90], fov: 45, near: 0.1, far: 5000 }}
          >
            <PreviewScene
              model={parsedModel}
              wireframe={wireframe}
              resetViewTick={resetViewTick}
              captureVersionId={canCaptureThumbnail ? props.thumbnailVersionId : null}
              onThumbnailCaptured={canCaptureThumbnail ? props.onThumbnailCaptured : null}
            />
          </Canvas>
        </div>

        {renderState.status === 'rendering' ? (
          <div className="model-preview-overlay" role="status" aria-live="polite">
            <span className="model-preview-spinner" aria-hidden="true" />
            <span>Rendering…</span>
          </div>
        ) : null}

        {renderState.status === 'idle' && parsedModel === null ? (
          <div className="model-preview-empty muted">
            Write OpenSCAD code or generate a lithophane to preview it in 3D.
          </div>
        ) : null}
      </div>

      {renderState.status === 'error' && renderState.error !== null ? (
        <div className="model-preview-error" role="alert">
          <div className="model-preview-error-head">
            <div className="model-preview-error-title">OpenSCAD compile error</div>
            {props.onFixWithAi !== null ? (
              <button
                type="button"
                className="btn btn-primary model-preview-fix-btn"
                disabled={fixing || props.aiGenerating}
                onClick={handleFixWithAi}
              >
                {fixing ? 'Fixing…' : 'Fix with AI'}
              </button>
            ) : null}
          </div>
          <pre className="model-preview-stderr">{renderState.error}</pre>
          {fixError.length > 0 ? (
            <div className="model-preview-fix-feedback">
              <ErrorBanner message={fixError} />
              {showFixSettingsLink ? (
                <Link to="/settings" className="btn btn-ghost model-preview-settings-link">
                  Open AI Settings
                </Link>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      {parseOutcome.error !== null ? (
        <div className="model-preview-error" role="alert">
          <div className="model-preview-error-title">Model preview error</div>
          <pre className="model-preview-stderr">{parseOutcome.error}</pre>
        </div>
      ) : null}
    </section>
  );
}
