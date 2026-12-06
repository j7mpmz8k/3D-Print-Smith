import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Link } from 'react-router-dom';
import { Canvas, useThree, type ThreeEvent } from '@react-three/fiber';
import { Grid, OrbitControls } from '@react-three/drei';
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import type { AiLaserHighlight, LaserColor } from '../api/aiApi';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import { ApiError, getApiErrorMessage } from '../api/httpClient';
import { useOpenScad } from '../hooks/useOpenScad';
import type { VersionSaveSource } from '../hooks/useProject';
import { generateCadImportScad } from '../lib/cadConverter';
import {
  analyzeMeshIslands,
  buildIslandHighlightGeometry,
  exportGeometryWithoutIsland,
  type MeshIslandAnalysis,
} from '../lib/meshIslands';
import type { PlaneCutKeep } from '../lib/scadTransforms';
import { downloadStl } from '../lib/stlDownload';
import { computeStlPrintStats } from '../lib/stlPrintStats';
import Edit3dToolbar from './Edit3dToolbar';
import ErrorBanner from './ErrorBanner';
import LaserControls, { getLaserColorHex } from './LaserControls';
import './ModelPreview.css';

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
  onLaserHighlightsChange: (highlights: AiLaserHighlight[]) => void;
  onRegisterSnapshotCapture: (
    fn: ((includeLaserOverlay: boolean) => string | null) | null,
  ) => void;
}

interface DimensionsMm {
  x: number;
  y: number;
  z: number;
}

interface ParsedModel {
  geometry: THREE.BufferGeometry;
  dimensions: DimensionsMm;
  rawMinZ: number;
  rawMaxZ: number;
  maxExtent: number;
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

interface LaserPoint2d {
  nx: number;
  ny: number;
}

interface LaserHit3d {
  x: number;
  y: number;
  z: number;
}

interface LaserStroke {
  color: LaserColor;
  points2d: LaserPoint2d[];
  hits3d: LaserHit3d[];
}

interface SceneBridge {
  captureSnapshot: (laserCanvas: HTMLCanvasElement | null) => string | null;
  raycastSurfacePoint: (nx: number, ny: number) => LaserHit3d | null;
}

interface SceneProps {
  model: ParsedModel | null;
  wireframe: boolean;
  resetViewTick: number;
  orbitEnabled: boolean;
  planeCutVisible: boolean;
  planeCutZMm: number;
  deleteObjectActive: boolean;
  islandAnalysis: MeshIslandAnalysis | null;
  hoveredIslandId: number | null;
  onHoverIsland: (islandId: number | null) => void;
  onSelectDeleteIsland: (islandId: number) => void;
  captureVersionId: number | null;
  onThumbnailCaptured: ((versionId: number, pngBlob: Blob) => void) | null;
  sceneBridgeRef: MutableRefObject<SceneBridge | null>;
}

const MAX_THUMBNAIL_WIDTH = 640;
const MAX_THUMBNAIL_HEIGHT = 480;
const MAX_SNAPSHOT_WIDTH = 800;
const MAX_SNAPSHOT_HEIGHT = 600;
const SNAPSHOT_JPEG_QUALITY = 0.85;
const SNAPSHOT_FALLBACK_QUALITY = 0.65;
const MAX_SNAPSHOT_DATA_URL_LENGTH = 680000;
const BUILD_PLATE_MM = 220;
const RENDER_OVERLAY_DELAY_MS = 150;
const LASER_COLOR_ORDER: LaserColor[] = ['red', 'green', 'blue', 'yellow'];
const MAX_LASER_POINT_COUNT = 100000;
const MIN_STROKE_STEP_NORM = 0.002;
const MAX_CLICK_ORBIT_DELTA = 4;
const NOOP_RAYCAST = (): void => {
  // Visual overlays (hover highlight, cutting plane) must never intercept
  // pointer hover/click raycasts meant for the model mesh underneath.
};

function parseAndCenterStl(stl: ArrayBuffer): ParsedModel {
  const loader = new STLLoader();
  const geometry = loader.parse(stl);
  geometry.computeBoundingBox();

  const box = geometry.boundingBox;
  if (box === null || box.isEmpty()) {
    return {
      geometry,
      dimensions: { x: 0, y: 0, z: 0 },
      rawMinZ: 0,
      rawMaxZ: 0,
      maxExtent: 0,
    };
  }

  const sizeX = Math.max(0, box.max.x - box.min.x);
  const sizeY = Math.max(0, box.max.y - box.min.y);
  const sizeZ = Math.max(0, box.max.z - box.min.z);
  const rawMinZ = box.min.z;
  const rawMaxZ = box.max.z;
  const maxExtent = Math.max(
    Math.abs(box.min.x),
    Math.abs(box.max.x),
    Math.abs(box.min.y),
    Math.abs(box.max.y),
    Math.abs(box.min.z),
    Math.abs(box.max.z),
    sizeX,
    sizeY,
    sizeZ,
  );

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
    rawMinZ,
    rawMaxZ,
    maxExtent,
  };
}

function formatMm(value: number): string {
  return value.toFixed(1);
}

function formatCompactStat(value: number): string {
  if (value > 0 && value < 1) {
    return value.toFixed(2);
  }
  return value.toFixed(1);
}

function roundCoord(value: number): number {
  const rounded = Number(value.toFixed(2));
  if (Object.is(rounded, -0)) {
    return 0;
  }
  return rounded;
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

function aggregateLaserHighlights(strokes: LaserStroke[]): AiLaserHighlight[] {
  const grouped = new Map<LaserColor, LaserHit3d[]>();
  for (const stroke of strokes) {
    if (stroke.hits3d.length === 0) {
      continue;
    }
    let bucket = grouped.get(stroke.color);
    if (bucket === undefined) {
      bucket = [];
      grouped.set(stroke.color, bucket);
    }
    for (const hit of stroke.hits3d) {
      bucket.push(hit);
    }
  }

  const highlights: AiLaserHighlight[] = [];
  for (const color of LASER_COLOR_ORDER) {
    const points = grouped.get(color);
    if (points === undefined || points.length === 0) {
      continue;
    }
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    let validCount = 0;

    for (const point of points) {
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) {
        continue;
      }
      if (point.x < minX) {
        minX = point.x;
      }
      if (point.y < minY) {
        minY = point.y;
      }
      if (point.z < minZ) {
        minZ = point.z;
      }
      if (point.x > maxX) {
        maxX = point.x;
      }
      if (point.y > maxY) {
        maxY = point.y;
      }
      if (point.z > maxZ) {
        maxZ = point.z;
      }
      sumX += point.x;
      sumY += point.y;
      sumZ += point.z;
      validCount += 1;
    }

    if (validCount < 1) {
      continue;
    }

    const rMinX = roundCoord(minX);
    const rMinY = roundCoord(minY);
    const rMinZ = roundCoord(minZ);
    const rMaxX = Math.max(rMinX, roundCoord(maxX));
    const rMaxY = Math.max(rMinY, roundCoord(maxY));
    const rMaxZ = Math.max(rMinZ, roundCoord(maxZ));

    highlights.push({
      color,
      minX: rMinX,
      minY: rMinY,
      minZ: rMinZ,
      maxX: rMaxX,
      maxY: rMaxY,
      maxZ: rMaxZ,
      centerX: roundCoord(sumX / validCount),
      centerY: roundCoord(sumY / validCount),
      centerZ: roundCoord(sumZ / validCount),
      pointCount: Math.min(validCount, MAX_LASER_POINT_COUNT),
    });
  }

  return highlights;
}

function drawLaserCanvas(canvas: HTMLCanvasElement, strokes: LaserStroke[]): void {
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    return;
  }
  const width = canvas.width;
  const height = canvas.height;
  ctx.clearRect(0, 0, width, height);
  if (width === 0 || height === 0 || strokes.length === 0) {
    return;
  }

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (const stroke of strokes) {
    if (stroke.points2d.length === 0) {
      continue;
    }
    const hex = getLaserColorHex(stroke.color);
    const first = stroke.points2d[0];
    const startX = first.nx * width;
    const startY = first.ny * height;

    if (stroke.points2d.length === 1) {
      ctx.save();
      ctx.shadowColor = hex;
      ctx.shadowBlur = 12 * dpr;
      ctx.fillStyle = hex;
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      ctx.arc(startX, startY, 5 * dpr, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      continue;
    }

    const tracePath = (): void => {
      ctx.beginPath();
      ctx.moveTo(startX, startY);
      for (const [index, pt] of stroke.points2d.entries()) {
        if (index === 0) {
          continue;
        }
        ctx.lineTo(pt.nx * width, pt.ny * height);
      }
    };

    ctx.save();
    ctx.strokeStyle = hex;
    ctx.shadowColor = hex;
    ctx.shadowBlur = 14 * dpr;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 10 * dpr;
    tracePath();
    ctx.stroke();

    ctx.shadowBlur = 4 * dpr;
    ctx.globalAlpha = 0.95;
    ctx.lineWidth = 4 * dpr;
    tracePath();
    ctx.stroke();
    ctx.restore();
  }
}

function PreviewScene(props: SceneProps) {
  const controlsRef = useRef<ComponentRef<typeof OrbitControls> | null>(null);
  const meshRef = useRef<THREE.Mesh | null>(null);
  const camera = useThree().camera;
  const gl = useThree().gl;
  const scene = useThree().scene;
  const model = props.model;
  const resetViewTick = props.resetViewTick;
  const captureVersionId = props.captureVersionId;
  const thumbnailCallbackRef = useRef(props.onThumbnailCaptured);
  thumbnailCallbackRef.current = props.onThumbnailCaptured;
  const capturedModelRef = useRef<ParsedModel | null>(null);
  const capturedVersionIdRef = useRef<number | null>(null);

  useEffect(() => {
    const bridgeRef = props.sceneBridgeRef;
    bridgeRef.current = {
      captureSnapshot(laserCanvas: HTMLCanvasElement | null): string | null {
        try {
          gl.render(scene, camera);
          const source = gl.domElement;
          if (source.width === 0 || source.height === 0) {
            return null;
          }
          const scale = Math.min(
            MAX_SNAPSHOT_WIDTH / source.width,
            MAX_SNAPSHOT_HEIGHT / source.height,
            1,
          );
          const outWidth = Math.max(1, Math.round(source.width * scale));
          const outHeight = Math.max(1, Math.round(source.height * scale));
          const offscreen = document.createElement('canvas');
          offscreen.width = outWidth;
          offscreen.height = outHeight;
          const context = offscreen.getContext('2d');
          if (context === null) {
            return null;
          }
          context.fillStyle = '#f4f1ea';
          context.fillRect(0, 0, outWidth, outHeight);
          context.drawImage(source, 0, 0, outWidth, outHeight);
          if (laserCanvas !== null && laserCanvas.width > 0 && laserCanvas.height > 0) {
            context.drawImage(laserCanvas, 0, 0, outWidth, outHeight);
          }
          let dataUrl = offscreen.toDataURL('image/jpeg', SNAPSHOT_JPEG_QUALITY);
          if (dataUrl.length > MAX_SNAPSHOT_DATA_URL_LENGTH) {
            dataUrl = offscreen.toDataURL('image/jpeg', SNAPSHOT_FALLBACK_QUALITY);
          }
          return dataUrl;
        } catch {
          return null;
        }
      },
      raycastSurfacePoint(nx: number, ny: number): LaserHit3d | null {
        const mesh = meshRef.current;
        if (mesh === null) {
          return null;
        }
        mesh.updateMatrixWorld();
        const raycaster = new THREE.Raycaster();
        const ndc = new THREE.Vector2(nx * 2 - 1, -(ny * 2 - 1));
        raycaster.setFromCamera(ndc, camera);
        const hits = raycaster.intersectObject(mesh, false);
        if (hits.length === 0) {
          return null;
        }
        const localPoint = mesh.worldToLocal(hits[0].point.clone());
        return {
          x: localPoint.x,
          y: localPoint.y,
          z: localPoint.z,
        };
      },
    };
    return () => {
      bridgeRef.current = null;
    };
  }, [gl, scene, camera, props.sceneBridgeRef]);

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

  useEffect(() => {
    if (model === null || captureVersionId === null) {
      return;
    }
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
        // Snapshotting is best-effort: never crash the preview or show an error.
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

  const highlightGeometry = useMemo<THREE.BufferGeometry | null>(() => {
    if (
      !props.deleteObjectActive
      || model === null
      || props.islandAnalysis === null
      || props.hoveredIslandId === null
    ) {
      return null;
    }
    return buildIslandHighlightGeometry(
      model.geometry,
      props.hoveredIslandId,
      props.islandAnalysis,
    );
  }, [props.deleteObjectActive, model, props.islandAnalysis, props.hoveredIslandId]);

  useEffect(() => {
    return () => {
      if (highlightGeometry !== null) {
        highlightGeometry.dispose();
      }
    };
  }, [highlightGeometry]);

  function resolveIslandFromFace(faceIndex: number | null | undefined): number | null {
    if (
      faceIndex === undefined
      || faceIndex === null
      || props.islandAnalysis === null
      || faceIndex < 0
      || faceIndex >= props.islandAnalysis.triangleIslandIds.length
    ) {
      return null;
    }
    return props.islandAnalysis.triangleIslandIds[faceIndex];
  }

  function handleMeshPointerMove(event: ThreeEvent<PointerEvent>): void {
    if (!props.deleteObjectActive) {
      return;
    }
    event.stopPropagation();
    const islandId = resolveIslandFromFace(event.faceIndex);
    if (islandId !== props.hoveredIslandId) {
      props.onHoverIsland(islandId);
    }
  }

  function handleMeshPointerOut(): void {
    if (props.deleteObjectActive && props.hoveredIslandId !== null) {
      props.onHoverIsland(null);
    }
  }

  function handleMeshClick(event: ThreeEvent<MouseEvent>): void {
    if (!props.deleteObjectActive || event.delta > MAX_CLICK_ORBIT_DELTA) {
      return;
    }
    event.stopPropagation();
    const islandId = resolveIslandFromFace(event.faceIndex);
    if (islandId !== null) {
      props.onSelectDeleteIsland(islandId);
    }
  }

  const cutPlaneSize =
    model === null ? 100 : Math.max(model.dimensions.x, model.dimensions.y, 40) * 1.4;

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
        <mesh
          ref={meshRef}
          geometry={model.geometry}
          rotation={[-Math.PI / 2, 0, 0]}
          onPointerMove={handleMeshPointerMove}
          onPointerOut={handleMeshPointerOut}
          onClick={handleMeshClick}
        >
          <meshStandardMaterial
            color="#c86414"
            roughness={0.45}
            metalness={0.08}
            wireframe={props.wireframe}
          />
        </mesh>
      ) : null}
      {highlightGeometry !== null ? (
        <mesh
          geometry={highlightGeometry}
          rotation={[-Math.PI / 2, 0, 0]}
          renderOrder={3}
          raycast={NOOP_RAYCAST}
        >
          <meshStandardMaterial
            color="#ef4444"
            emissive="#991b1b"
            emissiveIntensity={0.35}
            transparent
            opacity={0.55}
            polygonOffset
            polygonOffsetFactor={-1}
            polygonOffsetUnits={-1}
            depthWrite={false}
          />
        </mesh>
      ) : null}
      {props.planeCutVisible && model !== null ? (
        <mesh
          position={[0, props.planeCutZMm, 0]}
          rotation={[-Math.PI / 2, 0, 0]}
          renderOrder={2}
          raycast={NOOP_RAYCAST}
        >
          <planeGeometry args={[cutPlaneSize, cutPlaneSize]} />
          <meshBasicMaterial
            color="#d97706"
            transparent
            opacity={0.3}
            side={THREE.DoubleSide}
            depthWrite={false}
          />
        </mesh>
      ) : null}
      <OrbitControls
        ref={controlsRef}
        makeDefault
        enabled={props.orbitEnabled}
        enableDamping
        dampingFactor={0.08}
      />
    </>
  );
}

export default function ModelPreview(props: ModelPreviewProps) {
  const renderState = useOpenScad(props.scadCode);
  const [successfulRender, setSuccessfulRender] = useState<SuccessfulRender | null>(null);
  const [wireframe, setWireframe] = useState(false);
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
  }, [props.projectId]);

  useEffect(() => {
    activeStrokeRef.current = null;
    drawingPointerIdRef.current = null;
    setLaserStrokes([]);
  }, [props.laserClearTick]);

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
    if (islandCount <= 1 && deleteObjectActive) {
      setDeleteObjectActive(false);
      setHoveredIslandId(null);
    }
  }, [islandCount, deleteObjectActive]);

  const laserHighlights = useMemo(
    () => aggregateLaserHighlights(laserStrokes),
    [laserStrokes],
  );

  useEffect(() => {
    onLaserHighlightsChangeRef.current(laserHighlights);
  }, [laserHighlights]);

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
      }
      redrawLaserOverlay();
    };

    syncCanvasSize();
    const observer = new ResizeObserver(syncCanvasSize);
    observer.observe(viewport);
    return () => {
      observer.disconnect();
    };
  }, [redrawLaserOverlay]);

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
    activeStrokeRef.current = null;
    drawingPointerIdRef.current = null;
    setLaserStrokes([]);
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
      } else {
        setHoveredIslandId(null);
      }
      return next;
    });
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
          currentCode={props.scadCode}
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

      <div ref={viewportRef} className="model-preview-viewport">
        <div className="model-preview-canvas-wrap">
          <Canvas
            gl={{ preserveDrawingBuffer: true, antialias: true }}
            camera={{ position: [90, 70, 90], fov: 45, near: 0.1, far: 5000 }}
          >
            <PreviewScene
              model={parsedModel}
              wireframe={wireframe}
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
