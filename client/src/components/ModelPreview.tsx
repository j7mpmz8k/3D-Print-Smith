import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router-dom';
import { Canvas } from '@react-three/fiber';
import type { AiLaserHighlight } from '../api/aiApi';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import {
  formatActionError,
  getApiErrorMessage,
  isAbortError,
  shouldShowAiSettingsLink,
} from '../api/httpClient';
import { useLaserOverlay, type LaserSceneBridge } from '../hooks/useLaserOverlay';
import { useOpenScad } from '../hooks/useOpenScad';
import type { VersionSaveSource } from '../hooks/useProject';
import { useViewportShortcuts } from '../hooks/useViewportShortcuts';
import type { AiFixRequest } from '../hooks/useViewportBridge';
import { generateCadImportScad } from '../lib/cadConverter';
import { parseAndCenterStl, type LaserHit3d, type ParsedModel } from '../lib/laserUtils';
import { analyzeMeshIslands, exportGeometryWithoutIsland } from '../lib/meshIslands';
import { analyzePrintability, type MeasurePoint3d } from '../lib/printabilityCheck';
import {
  applyScadDrillHole,
  applyScadDropToBed,
  applyScadLayFlat,
  type PlaneCutKeep,
} from '../lib/scadTransforms';
import Edit3dToolbar, { type Edit3dSubtool } from './Edit3dToolbar';
import ErrorBanner from './ErrorBanner';
import LaserControls from './LaserControls';
import MeasureControls from './MeasureControls';
import ModelPreviewToolbar from './ModelPreviewToolbar';
import PreviewScene, { type CameraPreset } from './PreviewScene';
import './ModelPreview.css';

type PreviewTool = 'none' | 'laser' | 'edit3d' | 'measure';

interface CameraPresetButton {
  preset: CameraPreset;
  label: string;
}

interface ModelPreviewProps {
  projectId: number;
  scadCode: string;
  downloadFileName: string;
  isOwner: boolean;
  editingEnabled: boolean;
  hasUnsavedCode: boolean;
  // Version whose thumbnail may be captured, or null when no capture is
  // wanted (non-owners, versions that already have one, exhausted attempts).
  thumbnailVersionId: number | null;
  onThumbnailCaptured: ((versionId: number, pngBlob: Blob) => void) | null;
  onFixWithAi: ((request: AiFixRequest) => Promise<void>) | null;
  onSaveVersion: (
    scadCode: string,
    source: VersionSaveSource,
    prompt: string | null,
  ) => Promise<void>;
  onUploadCadAsset: (
    file: Blob,
    filename: string,
    storedFormat: CadStoredFormat,
    sourceFormat: string,
  ) => Promise<CadAssetMeta>;
  aiGenerating: boolean;
  laserClearTick: number;
  onLaserHighlightsChange: (highlights: AiLaserHighlight[], hasStrokes: boolean) => void;
  onRegisterSnapshotCapture: (
    fn: ((includeLaserOverlay: boolean) => string | null) | null,
  ) => void;
}

interface ParseOutcome {
  model: ParsedModel | null;
  error: string | null;
}

// Snapshot of the last compile that finished successfully: the STL bytes plus
// the download filename that was current at that moment. Keeping the name
// paired with the mesh guarantees an exported file never carries a newer
// version's filename than the geometry it contains.
interface SuccessfulRender {
  fileName: string;
  stl: ArrayBuffer;
}

interface MeasurePoints {
  pointA: MeasurePoint3d | null;
  pointB: MeasurePoint3d | null;
}

const RENDER_OVERLAY_DELAY_MS = 150;
const DEFAULT_DRILL_DIAMETER_MM = 3.2;
const EMPTY_MEASURE_POINTS: MeasurePoints = { pointA: null, pointB: null };
const CAMERA_PRESET_BUTTONS: CameraPresetButton[] = [
  { preset: 'top', label: 'Top' },
  { preset: 'front', label: 'Front' },
  { preset: 'side', label: 'Side' },
  { preset: 'iso', label: 'Iso' },
];

function confirmUnsavedDiscard(hasUnsavedCode: boolean): boolean {
  if (!hasUnsavedCode) {
    return true;
  }
  return window.confirm(
    'Applying this 3D edit will create a new version and discard your unsaved code edits. Continue?',
  );
}

function computeLayFlatRotatedMinZ(
  model: ParsedModel,
  faceNormal: { x: number; y: number; z: number },
): number | null {
  const length = Math.hypot(faceNormal.x, faceNormal.y, faceNormal.z);
  if (!Number.isFinite(length) || length < 1e-8) {
    return null;
  }
  const nx = faceNormal.x / length;
  const ny = faceNormal.y / length;
  const nz = faceNormal.z / length;
  const positionAttr = model.geometry.getAttribute('position');
  if (positionAttr === undefined || positionAttr.count === 0) {
    return null;
  }
  let minRotatedZ = Infinity;
  let index = 0;
  while (index < positionAttr.count) {
    const px = positionAttr.getX(index) + model.rawCenterX;
    const py = positionAttr.getY(index) + model.rawCenterY;
    const pz = positionAttr.getZ(index) + model.rawMinZ;
    const rotatedZ = -(nx * px + ny * py + nz * pz);
    if (Number.isFinite(rotatedZ) && rotatedZ < minRotatedZ) {
      minRotatedZ = rotatedZ;
    }
    index += 1;
  }
  return Number.isFinite(minRotatedZ) ? minRotatedZ : null;
}

export default function ModelPreview(props: ModelPreviewProps) {
  const renderState = useOpenScad(props.scadCode);
  const [successfulRender, setSuccessfulRender] = useState<SuccessfulRender | null>(null);
  const [activeTool, setActiveTool] = useState<PreviewTool>('none');
  const [wireframe, setWireframe] = useState(false);
  const [backlit, setBacklit] = useState(false);
  const [sectionActive, setSectionActive] = useState(false);
  const [sectionZMm, setSectionZMm] = useState(1);
  const [showOverhangs, setShowOverhangs] = useState(false);
  const [measurePoints, setMeasurePoints] = useState<MeasurePoints>(EMPTY_MEASURE_POINTS);
  const [cameraPreset, setCameraPreset] = useState<CameraPreset>('iso');
  const [resetViewTick, setResetViewTick] = useState(0);
  const [showRenderingOverlay, setShowRenderingOverlay] = useState(false);
  const [fixingTarget, setFixingTarget] = useState<AiFixRequest['kind'] | null>(null);
  const [fixError, setFixError] = useState('');
  const [showFixSettingsLink, setShowFixSettingsLink] = useState(false);

  const [edit3dSubtool, setEdit3dSubtool] = useState<Edit3dSubtool>('none');
  const [planeCutKeep, setPlaneCutKeep] = useState<PlaneCutKeep>('below');
  const [planeCutZMm, setPlaneCutZMm] = useState(1);
  const [drillDiameterMm, setDrillDiameterMm] = useState(DEFAULT_DRILL_DIAMETER_MM);
  const [hoveredIslandId, setHoveredIslandId] = useState<number | null>(null);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState('');

  const mountedRef = useRef(true);
  const scadCodeRef = useRef(props.scadCode);
  scadCodeRef.current = props.scadCode;
  const projectIdRef = useRef(props.projectId);
  projectIdRef.current = props.projectId;
  const sceneBridgeRef = useRef<LaserSceneBridge | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const laserActive = activeTool === 'laser';
  const edit3dOpen = activeTool === 'edit3d';
  const measureActive = activeTool === 'measure';
  const planeCutOpen = edit3dSubtool === 'planeCut';
  const deleteObjectActive = edit3dSubtool === 'deleteObject';
  const layFlatActive = edit3dSubtool === 'layFlat';
  const drillHoleActive = edit3dSubtool === 'drillHole';

  const laser = useLaserOverlay({
    laserActive,
    laserClearTick: props.laserClearTick,
    scadCode: props.scadCode,
    viewportRef,
    sceneBridgeRef,
    onLaserHighlightsChange: props.onLaserHighlightsChange,
    onRegisterSnapshotCapture: props.onRegisterSnapshotCapture,
  });

  function resetEdit3dSubtools(): void {
    setEdit3dSubtool('none');
    setHoveredIslandId(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setSuccessfulRender(null);
    setActiveTool('none');
    resetEdit3dSubtools();
    setEditError('');
    setShowOverhangs(false);
    setBacklit(false);
    setSectionActive(false);
    setCameraPreset('iso');
    setMeasurePoints(EMPTY_MEASURE_POINTS);
    setFixingTarget(null);
  }, [props.projectId]);

  useEffect(() => {
    setMeasurePoints(EMPTY_MEASURE_POINTS);
  }, [props.laserClearTick, props.scadCode]);

  useEffect(() => {
    if (renderState.status !== 'rendering') {
      setShowRenderingOverlay(false);
      return;
    }
    const timerId = setTimeout(() => setShowRenderingOverlay(true), RENDER_OVERLAY_DELAY_MS);
    return () => clearTimeout(timerId);
  }, [renderState.status]);

  useEffect(() => {
    setFixError('');
    setShowFixSettingsLink(false);
  }, [props.scadCode, renderState.error]);

  useEffect(() => {
    if (renderState.stl === null) {
      setSuccessfulRender(null);
      return;
    }
    if (
      renderState.status === 'success'
      && renderState.renderedCode === props.scadCode
    ) {
      setSuccessfulRender({ fileName: props.downloadFileName, stl: renderState.stl });
    }
  }, [props.downloadFileName, props.scadCode, renderState.renderedCode, renderState.stl, renderState.status]);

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

  const islandAnalysis = useMemo(
    () => (parsedModel === null ? null : analyzeMeshIslands(parsedModel.geometry)),
    [parsedModel],
  );
  const printability = useMemo(
    () =>
      parsedModel === null || islandAnalysis === null
        ? null
        : analyzePrintability(parsedModel.geometry, islandAnalysis),
    [parsedModel, islandAnalysis],
  );
  const islandCount = islandAnalysis === null ? 0 : islandAnalysis.islandCount;

  useEffect(() => {
    setMeasurePoints(EMPTY_MEASURE_POINTS);
    if (parsedModel === null) {
      setPlaneCutZMm(1);
      setSectionZMm(1);
      setSectionActive(false);
      setShowOverhangs(false);
      setActiveTool('none');
      resetEdit3dSubtools();
      return;
    }
    const midZ = Number((parsedModel.dimensions.z / 2).toFixed(1));
    setPlaneCutZMm(Math.max(0.5, midZ));
    setSectionZMm(Math.max(0.5, midZ));
  }, [parsedModel]);

  useEffect(() => {
    if (!props.editingEnabled) {
      setActiveTool((current) => (current === 'measure' ? current : 'none'));
      resetEdit3dSubtools();
    }
  }, [props.editingEnabled]);

  useEffect(() => {
    if (islandCount <= 1 && deleteObjectActive) {
      resetEdit3dSubtools();
    }
  }, [islandCount, deleteObjectActive]);

  function toggleTool(tool: 'laser' | 'edit3d' | 'measure'): void {
    if (parsedModel === null) {
      return;
    }
    if ((tool === 'laser' || tool === 'edit3d') && (!props.isOwner || !props.editingEnabled)) {
      return;
    }
    setActiveTool((current) => {
      const next: PreviewTool = current === tool ? 'none' : tool;
      if (next !== 'edit3d') {
        resetEdit3dSubtools();
      } else {
        setEditError('');
      }
      if (next !== 'measure') {
        setMeasurePoints(EMPTY_MEASURE_POINTS);
      }
      return next;
    });
  }

  function toggleEdit3dSubtool(subtool: Exclude<Edit3dSubtool, 'none'>): void {
    if (subtool === 'deleteObject' && islandCount <= 1) {
      return;
    }
    setEditError('');
    setHoveredIslandId(null);
    setEdit3dSubtool((current) => (current === subtool ? 'none' : subtool));
  }

  function handlePickMeasurePoint(point: MeasurePoint3d): void {
    setMeasurePoints((current) => {
      if (current.pointA === null || current.pointB !== null) {
        return { pointA: point, pointB: null };
      }
      return { pointA: current.pointA, pointB: point };
    });
  }

  function handleCameraSnap(preset: CameraPreset): void {
    if (parsedModel === null) {
      return;
    }
    laser.clearLaserStrokesIfPresent();
    setCameraPreset(preset);
    setResetViewTick((current) => current + 1);
  }

  function handleResetView(): void {
    handleCameraSnap('iso');
  }

  function handleSectionSliderChange(event: ChangeEvent<HTMLInputElement>): void {
    const parsed = Number(event.target.value);
    if (Number.isFinite(parsed)) {
      setSectionZMm(parsed);
    }
  }

  function handleExitTools(): void {
    setActiveTool('none');
    resetEdit3dSubtools();
    setMeasurePoints(EMPTY_MEASURE_POINTS);
    setSectionActive(false);
  }

  useViewportShortcuts({
    hasModel: parsedModel !== null,
    onResetView: handleResetView,
    onToggleWireframe: () => togglePreviewFlag(setWireframe),
    onToggleMeasure: () => toggleTool('measure'),
    onEscape: handleExitTools,
  });

  async function runEdit3dAction(work: (targetProjectId: number) => Promise<void>): Promise<void> {
    const targetProjectId = props.projectId;
    setEditBusy(true);
    setEditError('');
    try {
      await work(targetProjectId);
    } catch (caught) {
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        setEditError(formatActionError(caught, 'Unable to apply 3D edit.'));
      }
    } finally {
      if (mountedRef.current) {
        setEditBusy(false);
      }
    }
  }

  async function handleApplyScadTransform(nextCode: string, prompt: string): Promise<void> {
    if (editBusy || !props.editingEnabled || !confirmUnsavedDiscard(props.hasUnsavedCode)) {
      return;
    }
    await runEdit3dAction(async (targetProjectId) => {
      await props.onSaveVersion(nextCode, 'manual', prompt);
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        resetEdit3dSubtools();
      }
    });
  }

  function handlePickLayFlatFace(faceNormal: { x: number; y: number; z: number }): void {
    if (editBusy || !props.editingEnabled || parsedModel === null) {
      return;
    }
    setEditError('');
    let nextCode: string;
    try {
      const laidCode = applyScadLayFlat(props.scadCode, faceNormal);
      const rotatedMinZ = computeLayFlatRotatedMinZ(parsedModel, faceNormal);
      nextCode =
        rotatedMinZ !== null ? applyScadDropToBed(laidCode, rotatedMinZ) : laidCode;
    } catch (caught) {
      setEditError(caught instanceof Error ? caught.message : 'Unable to lay face flat.');
      return;
    }
    if (nextCode === props.scadCode) {
      setEditError('Selected face is already flat on the build plate.');
      return;
    }
    void handleApplyScadTransform(nextCode, 'Laid selected face flat on bed');
  }

  function handlePickDrillHolePoint(rawHitPoint: LaserHit3d): void {
    if (editBusy || !props.editingEnabled || parsedModel === null) {
      return;
    }
    setEditError('');
    let nextCode: string;
    try {
      nextCode = applyScadDrillHole(props.scadCode, rawHitPoint, drillDiameterMm, {
        minZ: parsedModel.rawMinZ,
        maxZ: parsedModel.rawMaxZ,
      });
    } catch (caught) {
      setEditError(caught instanceof Error ? caught.message : 'Unable to drill hole.');
      return;
    }
    void handleApplyScadTransform(nextCode, `Drilled ${drillDiameterMm} mm hole`);
  }

  async function handleDeleteIsland(islandId: number): Promise<void> {
    if (
      editBusy
      || !props.editingEnabled
      || parsedModel === null
      || islandAnalysis === null
      || islandAnalysis.islandCount <= 1
    ) {
      return;
    }
    if (
      !window.confirm('Delete this selected object and save as a new version?')
      || !confirmUnsavedDiscard(props.hasUnsavedCode)
    ) {
      return;
    }
    const geometry = parsedModel.geometry;
    await runEdit3dAction(async (targetProjectId) => {
      const stlBuf = exportGeometryWithoutIsland(geometry, islandId);
      const uploaded = await props.onUploadCadAsset(
        new Blob([stlBuf], { type: 'model/stl' }),
        'edited-objects.stl',
        'stl',
        'stl',
      );
      if (!mountedRef.current || projectIdRef.current !== targetProjectId) {
        return;
      }
      const nextCode = generateCadImportScad(
        {
          filename: uploaded.filename,
          originalFilename: uploaded.originalFilename,
          storedFormat: uploaded.storedFormat,
        },
        { extrudeHeightMm: 5, svgDpi: 96, center2d: true },
      );
      await props.onSaveVersion(nextCode, 'cad_import', 'Deleted selected 3D object');
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        resetEdit3dSubtools();
      }
    });
  }

  async function runFixWithAi(request: AiFixRequest): Promise<void> {
    if (fixingTarget !== null || props.aiGenerating || props.onFixWithAi === null) {
      return;
    }
    const targetCode = props.scadCode;
    const targetProjectId = props.projectId;
    setFixingTarget(request.kind);
    setFixError('');
    setShowFixSettingsLink(false);
    try {
      await props.onFixWithAi(request);
    } catch (caught) {
      if (
        !mountedRef.current
        || projectIdRef.current !== targetProjectId
        || scadCodeRef.current !== targetCode
        || isAbortError(caught)
      ) {
        return;
      }
      setShowFixSettingsLink(shouldShowAiSettingsLink(caught));
      setFixError(getApiErrorMessage(caught));
    } finally {
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        setFixingTarget(null);
      }
    }
  }

  function handleRequestFixWithAi(request: AiFixRequest): void {
    void runFixWithAi(request);
  }

  function togglePreviewFlag(setter: (updater: (current: boolean) => boolean) => void): void {
    if (parsedModel !== null) {
      setter((current) => !current);
    }
  }

  const canCaptureThumbnail =
    renderState.status === 'success'
    && renderState.renderedCode === props.scadCode
    && !backlit
    && !wireframe
    && !sectionActive
    && props.thumbnailVersionId !== null
    && props.onThumbnailCaptured !== null;

  const exportReady =
    renderState.status === 'success'
    && renderState.renderedCode === props.scadCode
    && successfulRender !== null
    && parsedModel !== null;

  const planeCutVisible =
    edit3dOpen && planeCutOpen && parsedModel !== null && parsedModel.dimensions.z >= 1;
  const pickCursorActive =
    measureActive || (edit3dOpen && (layFlatActive || drillHoleActive));

  const sectionHeightZ = parsedModel === null ? 1 : parsedModel.dimensions.z;
  const minSectionZ = sectionHeightZ >= 0.5 ? 0.5 : 0.1;
  const maxSectionZ = Math.max(minSectionZ, Number(sectionHeightZ.toFixed(1)));
  const sectionStep = sectionHeightZ < 10 ? 0.1 : 0.5;
  const clampedSectionZ = Math.min(maxSectionZ, Math.max(minSectionZ, sectionZMm));
  const compileError = renderState.status === 'error' ? renderState.error : null;
  const fixingWithAi = fixingTarget !== null || props.aiGenerating;
  const canToolbarFixWithAi =
    props.onFixWithAi !== null
    || fixingTarget === 'openEdges'
    || fixingTarget === 'floatingParts';

  return (
    <section className="model-preview" aria-label="3D model preview">
      <ModelPreviewToolbar
        projectId={props.projectId}
        scadCode={props.scadCode}
        laserClearTick={props.laserClearTick}
        isOwner={props.isOwner}
        editingEnabled={props.editingEnabled}
        parsedModel={parsedModel}
        printability={printability}
        activeTool={activeTool}
        wireframe={wireframe}
        backlit={backlit}
        sectionActive={sectionActive}
        showOverhangs={showOverhangs}
        exportReady={exportReady}
        exportStl={successfulRender === null ? null : successfulRender.stl}
        exportFileName={successfulRender === null ? null : successfulRender.fileName}
        fixingWithAi={fixingWithAi}
        fixingTarget={fixingTarget}
        fixError={compileError !== null ? '' : fixError}
        showFixSettingsLink={compileError !== null ? false : showFixSettingsLink}
        onFixWithAi={canToolbarFixWithAi ? handleRequestFixWithAi : null}
        onToggleTool={toggleTool}
        onResetView={handleResetView}
        onToggleWireframe={() => togglePreviewFlag(setWireframe)}
        onToggleBacklit={() => togglePreviewFlag(setBacklit)}
        onToggleSection={() => togglePreviewFlag(setSectionActive)}
        onToggleOverhangs={() => togglePreviewFlag(setShowOverhangs)}
      />

      {laserActive && props.isOwner ? (
        <LaserControls
          activeColor={laser.laserColor}
          strokeCount={laser.strokeCount}
          highlightedPointCount={laser.highlightedPointCount}
          onSelectColor={laser.setLaserColor}
          onUndo={laser.undoLaserStroke}
          onClear={laser.clearLaserStrokesIfPresent}
        />
      ) : null}

      {edit3dOpen && props.isOwner && parsedModel !== null ? (
        <Edit3dToolbar
          currentCode={props.scadCode}
          modelDimensions={parsedModel.dimensions}
          rawCenterX={parsedModel.rawCenterX}
          rawCenterY={parsedModel.rawCenterY}
          rawMinZ={parsedModel.rawMinZ}
          rawMaxZ={parsedModel.rawMaxZ}
          maxExtent={parsedModel.maxExtent}
          islandCount={islandCount}
          editingEnabled={props.editingEnabled}
          busy={editBusy}
          activeSubtool={edit3dSubtool}
          planeCutKeep={planeCutKeep}
          planeCutZMm={planeCutZMm}
          drillDiameterMm={drillDiameterMm}
          actionError={editError}
          onApplyScadTransform={handleApplyScadTransform}
          onToggleSubtool={toggleEdit3dSubtool}
          onPlaneCutKeepChange={setPlaneCutKeep}
          onPlaneCutZChange={setPlaneCutZMm}
          onDrillDiameterChange={setDrillDiameterMm}
        />
      ) : null}

      {measureActive && parsedModel !== null ? (
        <MeasureControls
          pointA={measurePoints.pointA}
          pointB={measurePoints.pointB}
          onClear={() => setMeasurePoints(EMPTY_MEASURE_POINTS)}
        />
      ) : null}

      {sectionActive && parsedModel !== null ? (
        <div className="model-preview-section-bar" role="region" aria-label="Cross-section slicer">
          <label className="model-preview-section-slider-wrap">
            <span className="model-preview-section-label">Section Z</span>
            <input
              type="range"
              className="model-preview-section-slider"
              min={minSectionZ}
              max={maxSectionZ}
              step={sectionStep}
              value={clampedSectionZ}
              onChange={handleSectionSliderChange}
            />
            <span className="model-preview-section-readout">
              {`${clampedSectionZ.toFixed(1)} / ${sectionHeightZ.toFixed(1)} mm`}
            </span>
          </label>
          <button
            type="button"
            className="btn btn-ghost model-preview-section-close"
            onClick={() => setSectionActive(false)}
          >
            Close
          </button>
        </div>
      ) : null}

      <div
        ref={viewportRef}
        className={
          pickCursorActive
            ? 'model-preview-viewport model-preview-viewport-measure'
            : 'model-preview-viewport'
        }
      >
        <div className="model-preview-canvas-wrap">
          <Canvas
            gl={{ preserveDrawingBuffer: true, antialias: true }}
            camera={{ position: [90, 70, 90], fov: 45, near: 0.1, far: 5000 }}
          >
            <PreviewScene
              model={parsedModel}
              wireframe={wireframe}
              backlit={backlit}
              sectionActive={sectionActive}
              sectionZMm={clampedSectionZ}
              showOverhangs={showOverhangs}
              printability={printability}
              cameraPreset={cameraPreset}
              resetViewTick={resetViewTick}
              orbitEnabled={!laserActive}
              planeCutVisible={planeCutVisible}
              planeCutZMm={planeCutZMm}
              deleteObjectActive={edit3dOpen && deleteObjectActive}
              islandAnalysis={islandAnalysis}
              hoveredIslandId={hoveredIslandId}
              onHoverIsland={setHoveredIslandId}
              onSelectDeleteIsland={(islandId) => {
                void handleDeleteIsland(islandId);
              }}
              layFlatActive={edit3dOpen && layFlatActive}
              onPickLayFlatFace={handlePickLayFlatFace}
              drillHoleActive={edit3dOpen && drillHoleActive}
              onPickDrillHolePoint={handlePickDrillHolePoint}
              measureActive={measureActive}
              measurePointA={measurePoints.pointA}
              measurePointB={measurePoints.pointB}
              onPickMeasurePoint={handlePickMeasurePoint}
              onCameraInteract={laser.clearLaserStrokesIfPresent}
              captureVersionId={canCaptureThumbnail ? props.thumbnailVersionId : null}
              onThumbnailCaptured={canCaptureThumbnail ? props.onThumbnailCaptured : null}
              sceneBridgeRef={sceneBridgeRef}
            />
          </Canvas>
        </div>

        <canvas
          ref={laser.laserCanvasRef}
          className={
            laserActive
              ? 'model-preview-laser-canvas model-preview-laser-canvas-active'
              : 'model-preview-laser-canvas'
          }
          onPointerDown={laser.handleLaserPointerDown}
          onPointerMove={laser.handleLaserPointerMove}
          onPointerUp={laser.finishLaserStroke}
          onPointerCancel={laser.finishLaserStroke}
        />

        {parsedModel !== null ? (
          <div className="model-preview-camera-strip" role="group" aria-label="Camera snap views">
            {CAMERA_PRESET_BUTTONS.map((btn) => (
              <button
                key={btn.preset}
                type="button"
                aria-pressed={cameraPreset === btn.preset}
                className={
                  cameraPreset === btn.preset
                    ? 'btn btn-ghost model-preview-camera-btn model-preview-camera-btn-active'
                    : 'btn btn-ghost model-preview-camera-btn'
                }
                onClick={() => handleCameraSnap(btn.preset)}
              >
                {btn.label}
              </button>
            ))}
          </div>
        ) : null}

        {showRenderingOverlay ? (
          <div className="model-preview-overlay">
            <span className="model-preview-spinner" aria-hidden="true" />
            <span>
              <span role="status" aria-live="polite">Compiling…</span>
              <span aria-hidden="true">{` ${(renderState.elapsedMs / 1000).toFixed(1)}s`}</span>
            </span>
            <button
              type="button"
              className="btn btn-ghost model-preview-cancel-btn"
              onClick={renderState.cancelRender}
            >
              Cancel
            </button>
          </div>
        ) : null}

        {renderState.status === 'cancelled' ? (
          <div className="model-preview-overlay" role="status" aria-live="polite">
            <span>Compilation cancelled</span>
            <button
              type="button"
              className="btn btn-primary model-preview-cancel-btn"
              onClick={renderState.retryRender}
            >
              Recompile
            </button>
          </div>
        ) : null}

        {renderState.status === 'idle' && parsedModel === null ? (
          <div className="model-preview-empty muted">
            Write OpenSCAD code or generate a lithophane to preview it in 3D.
          </div>
        ) : null}
      </div>

      {compileError !== null ? (
        <div className="model-preview-error" role="alert">
          <div className="model-preview-error-head">
            <div className="model-preview-error-title">OpenSCAD compile error</div>
            {props.onFixWithAi !== null ? (
              <button
                type="button"
                className="btn btn-primary model-preview-fix-btn"
                disabled={fixingWithAi}
                onClick={() => handleRequestFixWithAi({ kind: 'compileError', compileError })}
              >
                {fixingTarget === 'compileError' ? 'Fixing…' : 'Fix with AI'}
              </button>
            ) : null}
          </div>
          <pre className="model-preview-stderr">{compileError}</pre>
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
