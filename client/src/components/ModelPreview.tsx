import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Link } from 'react-router-dom';
import { Canvas } from '@react-three/fiber';
import type { AiLaserHighlight, LaserColor } from '../api/aiApi';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import { ApiError, getApiErrorMessage } from '../api/httpClient';
import { useOpenScad } from '../hooks/useOpenScad';
import type { VersionSaveSource } from '../hooks/useProject';
import { generateCadImportScad } from '../lib/cadConverter';
import { aggregateLaserHighlights, drawLaserCanvas, parseAndCenterStl } from '../lib/laserUtils';
import type { LaserHit3d, LaserPoint2d, LaserStroke, ParsedModel } from '../lib/laserUtils';
import { analyzeMeshIslands, exportGeometryWithoutIsland } from '../lib/meshIslands';
import { analyzePrintability, type MeasurePoint3d } from '../lib/printabilityCheck';
import {
  applyScadDrillHole,
  applyScadLayFlat,
  type PlaneCutKeep,
} from '../lib/scadTransforms';
import Edit3dToolbar, { type Edit3dSubtool } from './Edit3dToolbar';
import ErrorBanner from './ErrorBanner';
import LaserControls from './LaserControls';
import MeasureControls from './MeasureControls';
import ModelPreviewToolbar from './ModelPreviewToolbar';
import PreviewScene, { type CameraPreset, type SceneBridge } from './PreviewScene';
import './ModelPreview.css';

type PreviewTool = 'none' | 'laser' | 'edit3d' | 'measure';

interface CameraPresetButton {
  preset: CameraPreset;
  label: string;
}

interface ModelPreviewProps {
  projectId: number;
  scadCode: string;
  committedScadCode: string;
  downloadFileName: string;
  isOwner: boolean;
  editingEnabled: boolean;
  hasUnsavedCode: boolean;
  // Version whose thumbnail may be captured, or null when no capture is
  // wanted (non-owners, versions that already have one, exhausted attempts).
  thumbnailVersionId: number | null;
  onThumbnailCaptured: ((versionId: number, pngBlob: Blob) => void) | null;
  onFixWithAi: ((compileError: string) => Promise<void>) | null;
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
const MIN_STROKE_STEP_NORM = 0.002;
const DEFAULT_DRILL_DIAMETER_MM = 3.2;
const EMPTY_MEASURE_POINTS: MeasurePoints = { pointA: null, pointB: null };
const CAMERA_PRESET_BUTTONS: CameraPresetButton[] = [
  { preset: 'top', label: 'Top' },
  { preset: 'front', label: 'Front' },
  { preset: 'side', label: 'Side' },
  { preset: 'iso', label: 'Iso' },
];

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

function confirmUnsavedDiscard(hasUnsavedCode: boolean): boolean {
  if (!hasUnsavedCode) {
    return true;
  }
  return window.confirm(
    'Applying this 3D edit will create a new version and discard your unsaved code edits. Continue?',
  );
}

function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tagName = target.tagName;
  if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') {
    return true;
  }
  if (target.isContentEditable) {
    return true;
  }
  return target.closest('.cm-content') !== null;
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
  const [fixing, setFixing] = useState(false);
  const [fixError, setFixError] = useState('');
  const [showFixSettingsLink, setShowFixSettingsLink] = useState(false);

  const [laserColor, setLaserColor] = useState<LaserColor>('red');
  const [laserStrokes, setLaserStrokes] = useState<LaserStroke[]>([]);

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
  const sceneBridgeRef = useRef<SceneBridge | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const laserCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const laserStrokesRef = useRef<LaserStroke[]>([]);
  laserStrokesRef.current = laserStrokes;
  const activeStrokeRef = useRef<LaserStroke | null>(null);
  const drawingPointerIdRef = useRef<number | null>(null);
  const onLaserHighlightsChangeRef = useRef(props.onLaserHighlightsChange);
  onLaserHighlightsChangeRef.current = props.onLaserHighlightsChange;
  const shortcutHandlersRef = useRef<{
    hasModel: boolean;
    onResetView: () => void;
    onToggleWireframe: () => void;
    onToggleMeasure: () => void;
    onEscape: () => void;
  }>({
    hasModel: false,
    onResetView: () => {},
    onToggleWireframe: () => {},
    onToggleMeasure: () => {},
    onEscape: () => {},
  });

  const laserActive = activeTool === 'laser';
  const edit3dOpen = activeTool === 'edit3d';
  const measureActive = activeTool === 'measure';
  const planeCutOpen = edit3dSubtool === 'planeCut';
  const deleteObjectActive = edit3dSubtool === 'deleteObject';
  const layFlatActive = edit3dSubtool === 'layFlat';
  const drillHoleActive = edit3dSubtool === 'drillHole';

  function resetEdit3dSubtools(): void {
    setEdit3dSubtool('none');
    setHoveredIslandId(null);
  }

  const clearLaserStrokesIfPresent = useCallback((): void => {
    const hadActive = activeStrokeRef.current !== null || drawingPointerIdRef.current !== null;
    const hadStrokes = laserStrokesRef.current.length > 0;
    activeStrokeRef.current = null;
    drawingPointerIdRef.current = null;
    if (hadActive || hadStrokes) {
      laserStrokesRef.current = [];
      setLaserStrokes([]);
    }
  }, []);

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
  }, [props.projectId]);

  useEffect(() => {
    clearLaserStrokesIfPresent();
    setMeasurePoints(EMPTY_MEASURE_POINTS);
  }, [props.laserClearTick, props.scadCode, clearLaserStrokesIfPresent]);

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
    if (
      renderState.status === 'success'
      && renderState.stl !== null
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
    () => (parsedModel === null ? null : analyzePrintability(parsedModel.geometry)),
    [parsedModel],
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

  const laserHighlights = useMemo(
    () => aggregateLaserHighlights(laserStrokes),
    [laserStrokes],
  );
  const hasLaserStrokes = laserStrokes.length > 0;

  useEffect(() => {
    onLaserHighlightsChangeRef.current(laserHighlights, hasLaserStrokes);
  }, [laserHighlights, hasLaserStrokes]);

  const redrawLaserOverlay = useCallback((): void => {
    const canvas = laserCanvasRef.current;
    if (canvas === null) {
      return;
    }
    const toDraw =
      activeStrokeRef.current === null
        ? laserStrokesRef.current
        : [...laserStrokesRef.current, activeStrokeRef.current];
    drawLaserCanvas(canvas, toDraw);
  }, []);

  useEffect(() => {
    redrawLaserOverlay();
  }, [laserStrokes, laserActive, redrawLaserOverlay]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (viewport === null) {
      return;
    }
    const syncCanvasSize = (): void => {
      const canvas = laserCanvasRef.current;
      if (canvas === null) {
        return;
      }
      const rect = viewport.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const nextWidth = Math.max(1, Math.round(rect.width * dpr));
      const nextHeight = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== nextWidth || canvas.height !== nextHeight) {
        canvas.width = nextWidth;
        canvas.height = nextHeight;
        clearLaserStrokesIfPresent();
      }
      redrawLaserOverlay();
    };

    syncCanvasSize();
    const observer = new ResizeObserver(syncCanvasSize);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [redrawLaserOverlay, clearLaserStrokesIfPresent]);

  const registerSnapshotCapture = props.onRegisterSnapshotCapture;
  useEffect(() => {
    registerSnapshotCapture((includeLaserOverlay: boolean): string | null => {
      const bridge = sceneBridgeRef.current;
      if (bridge === null) {
        return null;
      }
      const overlay =
        includeLaserOverlay && laserStrokesRef.current.length > 0
          ? laserCanvasRef.current
          : null;
      return bridge.captureSnapshot(overlay);
    });
    return () => registerSnapshotCapture(null);
  }, [registerSnapshotCapture]);

  function getNormalizedPointer(event: ReactPointerEvent<HTMLCanvasElement>): LaserPoint2d | null {
    const canvas = laserCanvasRef.current;
    if (canvas === null) {
      return null;
    }
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return null;
    }
    return {
      nx: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      ny: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
    };
  }

  function raycastSurfaceHit(point: LaserPoint2d): LaserHit3d | null {
    const bridge = sceneBridgeRef.current;
    return bridge === null ? null : bridge.raycastSurfacePoint(point.nx, point.ny);
  }

  function handleLaserPointerDown(event: ReactPointerEvent<HTMLCanvasElement>): void {
    if (!laserActive || event.button !== 0) {
      return;
    }
    const point = getNormalizedPointer(event);
    if (point === null) {
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    drawingPointerIdRef.current = event.pointerId;
    const hit = raycastSurfaceHit(point);
    activeStrokeRef.current = {
      color: laserColor,
      points2d: [point],
      hits3d: hit === null ? [] : [hit],
    };
    redrawLaserOverlay();
  }

  function handleLaserPointerMove(event: ReactPointerEvent<HTMLCanvasElement>): void {
    const activeStroke = activeStrokeRef.current;
    if (!laserActive || activeStroke === null || drawingPointerIdRef.current !== event.pointerId) {
      return;
    }
    const point = getNormalizedPointer(event);
    if (point === null) {
      return;
    }
    const prev = activeStroke.points2d[activeStroke.points2d.length - 1];
    const dx = point.nx - prev.nx;
    const dy = point.ny - prev.ny;
    if (dx * dx + dy * dy < MIN_STROKE_STEP_NORM * MIN_STROKE_STEP_NORM) {
      return;
    }
    activeStroke.points2d.push(point);
    const hit = raycastSurfaceHit(point);
    if (hit !== null) {
      activeStroke.hits3d.push(hit);
    }
    redrawLaserOverlay();
  }

  function finishLaserStroke(event: ReactPointerEvent<HTMLCanvasElement>): void {
    const activeStroke = activeStrokeRef.current;
    if (activeStroke === null || drawingPointerIdRef.current !== event.pointerId) {
      return;
    }
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    activeStrokeRef.current = null;
    drawingPointerIdRef.current = null;
    setLaserStrokes((current) => [...current, activeStroke]);
  }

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
    clearLaserStrokesIfPresent();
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

  shortcutHandlersRef.current = {
    hasModel: parsedModel !== null,
    onResetView: handleResetView,
    onToggleWireframe: () => {
      if (parsedModel !== null) {
        setWireframe((current) => !current);
      }
    },
    onToggleMeasure: () => {
      toggleTool('measure');
    },
    onEscape: handleExitTools,
  };

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      if (isEditableShortcutTarget(event.target)) {
        return;
      }
      if (document.querySelector('[role="dialog"]') !== null) {
        return;
      }
      const handlers = shortcutHandlersRef.current;
      switch (event.key) {
        case 'f':
        case 'F':
          if (handlers.hasModel) {
            event.preventDefault();
            handlers.onResetView();
          }
          break;
        case 'w':
        case 'W':
          if (handlers.hasModel) {
            event.preventDefault();
            handlers.onToggleWireframe();
          }
          break;
        case 'm':
        case 'M':
          if (handlers.hasModel) {
            event.preventDefault();
            handlers.onToggleMeasure();
          }
          break;
        case 'Escape':
          handlers.onEscape();
          break;
        default:
          break;
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  async function runEdit3dAction(work: (targetProjectId: number) => Promise<void>): Promise<void> {
    const targetProjectId = props.projectId;
    setEditBusy(true);
    setEditError('');
    try {
      await work(targetProjectId);
    } catch (caught) {
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        setEditError(getApiErrorMessage(caught));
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
      nextCode = applyScadLayFlat(props.committedScadCode, faceNormal);
    } catch (caught) {
      setEditError(caught instanceof Error ? caught.message : 'Unable to lay face flat.');
      return;
    }
    if (nextCode === props.committedScadCode) {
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
      nextCode = applyScadDrillHole(props.committedScadCode, rawHitPoint, drillDiameterMm, {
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

  async function handleFixWithAi(): Promise<void> {
    if (fixing || props.aiGenerating || props.onFixWithAi === null || renderState.error === null) {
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

  const canCaptureThumbnail =
    renderState.status === 'success'
    && renderState.renderedCode === props.scadCode
    && props.thumbnailVersionId !== null
    && props.onThumbnailCaptured !== null;

  const exportReady =
    renderState.status === 'success'
    && renderState.renderedCode === props.scadCode
    && successfulRender !== null
    && parsedModel !== null;

  let highlightedPointCount = 0;
  for (const highlight of laserHighlights) {
    highlightedPointCount += highlight.pointCount;
  }

  const planeCutVisible =
    edit3dOpen && planeCutOpen && parsedModel !== null && parsedModel.dimensions.z >= 1;
  const pickCursorActive =
    measureActive || (edit3dOpen && (layFlatActive || drillHoleActive));

  const sectionHeightZ = parsedModel === null ? 1 : parsedModel.dimensions.z;
  const minSectionZ = sectionHeightZ >= 0.5 ? 0.5 : 0.1;
  const maxSectionZ = Math.max(minSectionZ, Number(sectionHeightZ.toFixed(1)));
  const sectionStep = sectionHeightZ < 10 ? 0.1 : 0.5;
  const clampedSectionZ = Math.min(maxSectionZ, Math.max(minSectionZ, sectionZMm));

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
        onToggleTool={toggleTool}
        onResetView={handleResetView}
        onToggleWireframe={() => {
          if (parsedModel !== null) {
            setWireframe((current) => !current);
          }
        }}
        onToggleBacklit={() => {
          if (parsedModel !== null) {
            setBacklit((current) => !current);
          }
        }}
        onToggleSection={() => {
          if (parsedModel !== null) {
            setSectionActive((current) => !current);
          }
        }}
        onToggleOverhangs={() => {
          if (parsedModel !== null) {
            setShowOverhangs((current) => !current);
          }
        }}
      />

      {laserActive && props.isOwner ? (
        <LaserControls
          activeColor={laserColor}
          strokeCount={laserStrokes.length}
          highlightedPointCount={highlightedPointCount}
          onSelectColor={setLaserColor}
          onUndo={() => setLaserStrokes((current) => current.slice(0, -1))}
          onClear={clearLaserStrokesIfPresent}
        />
      ) : null}

      {edit3dOpen && props.isOwner && parsedModel !== null ? (
        <Edit3dToolbar
          currentCode={props.committedScadCode}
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
              onCameraInteract={clearLaserStrokesIfPresent}
              captureVersionId={canCaptureThumbnail ? props.thumbnailVersionId : null}
              onThumbnailCaptured={canCaptureThumbnail ? props.onThumbnailCaptured : null}
              sceneBridgeRef={sceneBridgeRef}
            />
          </Canvas>
        </div>

        <canvas
          ref={laserCanvasRef}
          className={
            laserActive
              ? 'model-preview-laser-canvas model-preview-laser-canvas-active'
              : 'model-preview-laser-canvas'
          }
          onPointerDown={handleLaserPointerDown}
          onPointerMove={handleLaserPointerMove}
          onPointerUp={finishLaserStroke}
          onPointerCancel={finishLaserStroke}
        />

        {parsedModel !== null ? (
          <div className="model-preview-camera-strip" role="group" aria-label="Camera snap views">
            {CAMERA_PRESET_BUTTONS.map((btn) => (
              <button
                key={btn.preset}
                type="button"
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
          <div className="model-preview-overlay" role="status" aria-live="polite">
            <span className="model-preview-spinner" aria-hidden="true" />
            <span>{`Compiling… ${(renderState.elapsedMs / 1000).toFixed(1)}s`}</span>
            <button
              type="button"
              className="btn btn-ghost model-preview-cancel-btn"
              onClick={renderState.cancelRender}
            >
              Cancel
            </button>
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
