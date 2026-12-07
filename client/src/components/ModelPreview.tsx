import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Link } from 'react-router-dom';
import { Canvas } from '@react-three/fiber';
import type { AiLaserHighlight, LaserColor } from '../api/aiApi';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import { ApiError, getApiErrorMessage } from '../api/httpClient';
import { useOpenScad } from '../hooks/useOpenScad';
import type { VersionSaveSource } from '../hooks/useProject';
import { generateCadImportScad } from '../lib/cadConverter';
import {
  aggregateLaserHighlights,
  drawLaserCanvas,
  parseAndCenterStl,
  type LaserHit3d,
  type LaserPoint2d,
  type LaserStroke,
  type ParsedModel,
} from '../lib/laserUtils';
import {
  analyzeMeshIslands,
  exportGeometryWithoutIsland,
  type MeshIslandAnalysis,
} from '../lib/meshIslands';
import { exportModelFile, type ExportFormat } from '../lib/meshExporter';
import {
  analyzePrintability,
  type PrintabilityAnalysis,
} from '../lib/printabilityCheck';
import type { PlaneCutKeep } from '../lib/scadTransforms';
import { computeStlPrintStats } from '../lib/stlPrintStats';
import Edit3dToolbar from './Edit3dToolbar';
import ErrorBanner from './ErrorBanner';
import LaserControls from './LaserControls';
import MeasureControls, { type MeasurePoint3d } from './MeasureControls';
import PreviewScene, { type SceneBridge } from './PreviewScene';
import './ModelPreview.css';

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
// paired with the mesh is what guarantees a downloaded STL can never carry a
// newer version's filename than the geometry it contains.
interface SuccessfulRender {
  fileName: string;
  stl: ArrayBuffer;
}

interface MeasurePoints {
  pointA: MeasurePoint3d | null;
  pointB: MeasurePoint3d | null;
}

const BUILD_PLATE_MM = 220;
const RENDER_OVERLAY_DELAY_MS = 150;
const MIN_STROKE_STEP_NORM = 0.002;

function formatMm(value: number): string {
  return value.toFixed(1);
}

function formatCompactStat(value: number): string {
  if (value > 0 && value < 1) {
    return value.toFixed(2);
  }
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

export default function ModelPreview(props: ModelPreviewProps) {
  const renderState = useOpenScad(props.scadCode);
  const [successfulRender, setSuccessfulRender] = useState<SuccessfulRender | null>(null);
  const [wireframe, setWireframe] = useState(false);
  const [showOverhangs, setShowOverhangs] = useState(false);
  const [measureActive, setMeasureActive] = useState(false);
  const [measurePoints, setMeasurePoints] = useState<MeasurePoints>({
    pointA: null,
    pointB: null,
  });
  const [exportingFormat, setExportingFormat] = useState<ExportFormat | null>(null);
  const [exportError, setExportError] = useState('');
  const [resetViewTick, setResetViewTick] = useState(0);
  const [showRenderingOverlay, setShowRenderingOverlay] = useState(false);
  const [fixing, setFixing] = useState(false);
  const [fixError, setFixError] = useState('');
  const [showFixSettingsLink, setShowFixSettingsLink] = useState(false);

  const [laserActive, setLaserActive] = useState(false);
  const [laserColor, setLaserColor] = useState<LaserColor>('red');
  const [laserStrokes, setLaserStrokes] = useState<LaserStroke[]>([]);

  const [edit3dOpen, setEdit3dOpen] = useState(false);
  const [planeCutOpen, setPlaneCutOpen] = useState(false);
  const [planeCutKeep, setPlaneCutKeep] = useState<PlaneCutKeep>('below');
  const [planeCutZMm, setPlaneCutZMm] = useState(1);
  const [deleteObjectActive, setDeleteObjectActive] = useState(false);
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
    setLaserActive(false);
    setEdit3dOpen(false);
    setPlaneCutOpen(false);
    setDeleteObjectActive(false);
    setHoveredIslandId(null);
    setEditError('');
    setShowOverhangs(false);
    setMeasureActive(false);
    setMeasurePoints({ pointA: null, pointB: null });
    setExportError('');
  }, [props.projectId]);

  useEffect(() => {
    clearLaserStrokesIfPresent();
  }, [props.laserClearTick, props.scadCode, clearLaserStrokesIfPresent]);

  useEffect(() => {
    setMeasurePoints({ pointA: null, pointB: null });
    setExportError('');
  }, [props.scadCode]);

  useEffect(() => {
    if (renderState.status !== 'rendering') {
      setShowRenderingOverlay(false);
      return;
    }
    const timerId = setTimeout(() => {
      setShowRenderingOverlay(true);
    }, RENDER_OVERLAY_DELAY_MS);
    return () => {
      clearTimeout(timerId);
    };
  }, [renderState.status]);

  useEffect(() => {
    setFixError('');
    setShowFixSettingsLink(false);
  }, [props.scadCode, renderState.error]);

  useEffect(() => {
    if (renderState.status === 'success' && renderState.stl !== null) {
      setSuccessfulRender({ fileName: props.downloadFileName, stl: renderState.stl });
    }
  }, [props.downloadFileName, renderState.stl, renderState.status]);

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

  const printStats = useMemo(() => {
    if (parsedModel === null) {
      return null;
    }
    return computeStlPrintStats(parsedModel.geometry);
  }, [parsedModel]);

  const islandAnalysis = useMemo<MeshIslandAnalysis | null>(() => {
    if (parsedModel === null) {
      return null;
    }
    return analyzeMeshIslands(parsedModel.geometry);
  }, [parsedModel]);

  const printability = useMemo<PrintabilityAnalysis | null>(() => {
    if (parsedModel === null) {
      return null;
    }
    return analyzePrintability(parsedModel.geometry);
  }, [parsedModel]);

  const islandCount = islandAnalysis === null ? 0 : islandAnalysis.islandCount;

  useEffect(() => {
    if (parsedModel === null) {
      setPlaneCutZMm(1);
      return;
    }
    const midZ = Number((parsedModel.dimensions.z / 2).toFixed(1));
    setPlaneCutZMm(Math.max(0.5, midZ));
  }, [parsedModel]);

  useEffect(() => {
    if (!props.editingEnabled || parsedModel === null) {
      setLaserActive(false);
      setEdit3dOpen(false);
      setPlaneCutOpen(false);
      setDeleteObjectActive(false);
      setHoveredIslandId(null);
    }
  }, [props.editingEnabled, parsedModel]);

  useEffect(() => {
    if (parsedModel === null) {
      setShowOverhangs(false);
      setMeasureActive(false);
      setMeasurePoints({ pointA: null, pointB: null });
    }
  }, [parsedModel]);

  useEffect(() => {
    if (islandCount <= 1 && deleteObjectActive) {
      setDeleteObjectActive(false);
      setHoveredIslandId(null);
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
    return () => {
      observer.disconnect();
    };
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
    return () => {
      registerSnapshotCapture(null);
    };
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
    const nx = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const ny = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    return { nx, ny };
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
    const hits3d: LaserHit3d[] = [];
    const bridge = sceneBridgeRef.current;
    if (bridge !== null) {
      const hit = bridge.raycastSurfacePoint(point.nx, point.ny);
      if (hit !== null) {
        hits3d.push(hit);
      }
    }
    activeStrokeRef.current = {
      color: laserColor,
      points2d: [point],
      hits3d,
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
    const bridge = sceneBridgeRef.current;
    if (bridge !== null) {
      const hit = bridge.raycastSurfacePoint(point.nx, point.ny);
      if (hit !== null) {
        activeStroke.hits3d.push(hit);
      }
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

  function handleUndoLaser(): void {
    setLaserStrokes((current) => current.slice(0, -1));
  }

  function handleClearLaser(): void {
    clearLaserStrokesIfPresent();
  }

  function handleToggleLaser(): void {
    if (!props.isOwner || !props.editingEnabled || parsedModel === null) {
      return;
    }
    setLaserActive((current) => {
      const next = !current;
      if (next) {
        setEdit3dOpen(false);
        setPlaneCutOpen(false);
        setDeleteObjectActive(false);
        setHoveredIslandId(null);
        setMeasureActive(false);
        setMeasurePoints({ pointA: null, pointB: null });
      }
      return next;
    });
  }

  function handleToggleEdit3d(): void {
    if (!props.isOwner || !props.editingEnabled || parsedModel === null) {
      return;
    }
    setEdit3dOpen((current) => {
      const next = !current;
      if (next) {
        setLaserActive(false);
        setMeasureActive(false);
        setMeasurePoints({ pointA: null, pointB: null });
        setEditError('');
      } else {
        setPlaneCutOpen(false);
        setDeleteObjectActive(false);
        setHoveredIslandId(null);
      }
      return next;
    });
  }

  function handleTogglePlaneCut(): void {
    setPlaneCutOpen((current) => {
      const next = !current;
      if (next) {
        setDeleteObjectActive(false);
        setHoveredIslandId(null);
      }
      return next;
    });
  }

  function handleToggleDeleteObject(): void {
    if (islandCount <= 1) {
      return;
    }
    setDeleteObjectActive((current) => {
      const next = !current;
      if (next) {
        setPlaneCutOpen(false);
        setLaserActive(false);
        setMeasureActive(false);
        setMeasurePoints({ pointA: null, pointB: null });
      } else {
        setHoveredIslandId(null);
      }
      return next;
    });
  }

  function handleToggleMeasure(): void {
    if (parsedModel === null) {
      return;
    }
    setMeasureActive((current) => {
      const next = !current;
      if (next) {
        setLaserActive(false);
        setEdit3dOpen(false);
        setPlaneCutOpen(false);
        setDeleteObjectActive(false);
        setHoveredIslandId(null);
      } else {
        setMeasurePoints({ pointA: null, pointB: null });
      }
      return next;
    });
  }

  function handlePickMeasurePoint(point: MeasurePoint3d): void {
    setMeasurePoints((current) => {
      if (current.pointA === null || current.pointB !== null) {
        return { pointA: point, pointB: null };
      }
      return { pointA: current.pointA, pointB: point };
    });
  }

  function handleClearMeasure(): void {
    setMeasurePoints({ pointA: null, pointB: null });
  }

  function handleToggleOverhangs(): void {
    if (parsedModel === null) {
      return;
    }
    setShowOverhangs((current) => !current);
  }

  async function handleApplyScadTransform(nextCode: string, prompt: string): Promise<void> {
    if (editBusy || !props.editingEnabled) {
      return;
    }
    if (props.hasUnsavedCode) {
      const confirmed = window.confirm(
        'Applying a 3D edit will create a new version and discard your unsaved code edits. Continue?',
      );
      if (!confirmed) {
        return;
      }
    }

    const targetProjectId = props.projectId;
    setEditBusy(true);
    setEditError('');
    try {
      await props.onSaveVersion(nextCode, 'manual', prompt);
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        setPlaneCutOpen(false);
        setHoveredIslandId(null);
      }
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
    const confirmedDelete = window.confirm(
      'Delete this selected object and save as a new version?',
    );
    if (!confirmedDelete) {
      return;
    }
    if (props.hasUnsavedCode) {
      const confirmedUnsaved = window.confirm(
        'Applying this 3D edit will create a new version and discard your unsaved code edits. Continue?',
      );
      if (!confirmedUnsaved) {
        return;
      }
    }

    const targetProjectId = props.projectId;
    setEditBusy(true);
    setEditError('');
    try {
      const stlBuf = exportGeometryWithoutIsland(parsedModel.geometry, islandId);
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
        {
          extrudeHeightMm: 5,
          svgDpi: 96,
          center2d: true,
        },
      );
      await props.onSaveVersion(nextCode, 'cad_import', 'Deleted selected 3D object');
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        setDeleteObjectActive(false);
        setHoveredIslandId(null);
      }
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

  async function handleExport(format: ExportFormat): Promise<void> {
    if (exportingFormat !== null || successfulRender === null || parsedModel === null) {
      return;
    }
    const targetProjectId = props.projectId;
    setExportingFormat(format);
    setExportError('');
    try {
      await exportModelFile(
        successfulRender.stl,
        parsedModel.geometry,
        successfulRender.fileName,
        format,
      );
    } catch (caught) {
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        setExportError(getApiErrorMessage(caught));
      }
    } finally {
      if (mountedRef.current) {
        setExportingFormat(null);
      }
    }
  }

  function handleResetView(): void {
    if (parsedModel === null) {
      return;
    }
    clearLaserStrokesIfPresent();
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

  const exceedsBuildPlate =
    parsedModel !== null
    && (parsedModel.dimensions.x > BUILD_PLATE_MM || parsedModel.dimensions.y > BUILD_PLATE_MM);

  const canCaptureThumbnail =
    renderState.status === 'success'
    && renderState.renderedCode === props.scadCode
    && props.thumbnailVersionId !== null
    && props.onThumbnailCaptured !== null;

  let highlightedPointCount = 0;
  for (const highlight of laserHighlights) {
    highlightedPointCount += highlight.pointCount;
  }

  const planeCutVisible =
    edit3dOpen && planeCutOpen && parsedModel !== null && parsedModel.dimensions.z >= 1;

  const exportDisabled =
    renderState.status !== 'success'
    || successfulRender === null
    || parsedModel === null
    || exportingFormat !== null;

  let overhangBadgeLabel = '';
  if (showOverhangs && printability !== null) {
    if (printability.overhangTriangleCount > 0) {
      const pctText = printability.overhangPercent > 0 ? String(printability.overhangPercent) : '<0.1';
      overhangBadgeLabel = `${pctText}% overhangs (>45°)`;
    } else {
      overhangBadgeLabel = 'No steep overhangs (>45°)';
    }
  }

  let floatingWarningLabel = '';
  if (printability !== null && printability.floatingIslandCount > 0) {
    floatingWarningLabel =
      printability.floatingIslandCount === 1
        ? 'Floating part detected — needs supports'
        : `Floating parts (${printability.floatingIslandCount}) — needs supports`;
  }

  return (
    <section className="model-preview" aria-label="3D model preview">
      <div className="model-preview-toolbar">
        <div className="model-preview-meta">
          <div className="model-preview-dimensions">
            {parsedModel !== null ? (
              <span>
                {formatMm(parsedModel.dimensions.x)} × {formatMm(parsedModel.dimensions.y)} ×{' '}
                {formatMm(parsedModel.dimensions.z)} mm
              </span>
            ) : (
              <span className="muted">No model rendered</span>
            )}
          </div>
          {printStats !== null && printStats.triangleCount > 0 ? (
            <div className="model-preview-stats">
              {`${formatCompactStat(printStats.volumeCm3)} cm³ · ~${formatCompactStat(printStats.estimatedWeightGrams)}g PLA · ${printStats.triangleCount.toLocaleString()} tris`}
            </div>
          ) : null}
          {exceedsBuildPlate ? (
            <span className="model-preview-plate-warning">Exceeds 220×220 mm plate</span>
          ) : null}
          {floatingWarningLabel.length > 0 ? (
            <span className="model-preview-floating-warning" role="status">
              {floatingWarningLabel}
            </span>
          ) : null}
          {overhangBadgeLabel.length > 0 && printability !== null ? (
            <span
              className={
                printability.overhangTriangleCount > 0
                  ? 'model-preview-overhang-badge model-preview-overhang-badge-warn'
                  : 'model-preview-overhang-badge model-preview-overhang-badge-ok'
              }
              role="status"
            >
              {overhangBadgeLabel}
            </span>
          ) : null}
        </div>
        <div className="model-preview-actions">
          {props.isOwner ? (
            <>
              <button
                type="button"
                className={
                  laserActive
                    ? 'btn btn-ghost model-preview-control model-preview-control-active'
                    : 'btn btn-ghost model-preview-control'
                }
                aria-pressed={laserActive}
                disabled={!props.editingEnabled || parsedModel === null}
                onClick={handleToggleLaser}
              >
                Laser
              </button>
              <button
                type="button"
                className={
                  edit3dOpen
                    ? 'btn btn-ghost model-preview-control model-preview-control-active'
                    : 'btn btn-ghost model-preview-control'
                }
                aria-pressed={edit3dOpen}
                disabled={!props.editingEnabled || parsedModel === null}
                onClick={handleToggleEdit3d}
              >
                3D Edit
              </button>
            </>
          ) : null}
          <button
            type="button"
            className={
              measureActive
                ? 'btn btn-ghost model-preview-control model-preview-control-active'
                : 'btn btn-ghost model-preview-control'
            }
            aria-pressed={measureActive}
            disabled={parsedModel === null}
            onClick={handleToggleMeasure}
          >
            Measure
          </button>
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
            className={
              showOverhangs
                ? 'btn btn-ghost model-preview-control model-preview-control-active'
                : 'btn btn-ghost model-preview-control'
            }
            aria-pressed={showOverhangs}
            disabled={parsedModel === null}
            onClick={handleToggleOverhangs}
          >
            Overhangs
          </button>
          <div className="model-preview-export-group" role="group" aria-label="Export 3D model">
            <button
              type="button"
              className="btn btn-primary model-preview-download"
              disabled={exportDisabled}
              onClick={() => {
                void handleExport('stl');
              }}
            >
              Download STL
            </button>
            <button
              type="button"
              className="btn btn-ghost model-preview-export-btn"
              title="Download Wavefront OBJ"
              disabled={exportDisabled}
              onClick={() => {
                void handleExport('obj');
              }}
            >
              {exportingFormat === 'obj' ? 'OBJ…' : 'OBJ'}
            </button>
            <button
              type="button"
              className="btn btn-ghost model-preview-export-btn"
              title="Download binary glTF (GLB)"
              disabled={exportDisabled}
              onClick={() => {
                void handleExport('glb');
              }}
            >
              {exportingFormat === 'glb' ? 'GLB…' : 'GLB'}
            </button>
          </div>
        </div>
      </div>

      {exportError.length > 0 ? (
        <div className="model-preview-export-error">
          <ErrorBanner message={exportError} />
        </div>
      ) : null}

      {laserActive && props.isOwner ? (
        <LaserControls
          activeColor={laserColor}
          strokeCount={laserStrokes.length}
          highlightedPointCount={highlightedPointCount}
          onSelectColor={setLaserColor}
          onUndo={handleUndoLaser}
          onClear={handleClearLaser}
        />
      ) : null}

      {edit3dOpen && props.isOwner && parsedModel !== null ? (
        <Edit3dToolbar
          currentCode={props.committedScadCode}
          modelHeightZ={parsedModel.dimensions.z}
          rawMinZ={parsedModel.rawMinZ}
          rawMaxZ={parsedModel.rawMaxZ}
          maxExtent={parsedModel.maxExtent}
          islandCount={islandCount}
          editingEnabled={props.editingEnabled}
          busy={editBusy}
          planeCutOpen={planeCutOpen}
          planeCutKeep={planeCutKeep}
          planeCutZMm={planeCutZMm}
          deleteObjectActive={deleteObjectActive}
          actionError={editError}
          onApplyScadTransform={handleApplyScadTransform}
          onTogglePlaneCut={handleTogglePlaneCut}
          onPlaneCutKeepChange={setPlaneCutKeep}
          onPlaneCutZChange={setPlaneCutZMm}
          onToggleDeleteObject={handleToggleDeleteObject}
        />
      ) : null}

      {measureActive && parsedModel !== null ? (
        <MeasureControls
          pointA={measurePoints.pointA}
          pointB={measurePoints.pointB}
          onClear={handleClearMeasure}
        />
      ) : null}

      <div
        ref={viewportRef}
        className={
          measureActive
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
              showOverhangs={showOverhangs}
              printability={printability}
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

        {showRenderingOverlay ? (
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
