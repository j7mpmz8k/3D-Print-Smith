import { useCallback, useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import type { AiLaserHighlight } from '../api/aiApi';
import type { CadAssetMeta } from '../api/cadAssetsApi';
import type { VersionDetail } from '../api/versionsApi';
import { buildAiFixPrompt } from '../lib/projectPageUtils';
import { extractCadAssetReferences } from '../lib/scadCadRefs';

export type AiFixRequest =
  | { kind: 'compileError'; compileError: string }
  | { kind: 'openEdges'; openEdgeCount: number }
  | { kind: 'floatingParts'; floatingIslandCount: number };

type SnapshotCaptureFn = (includeLaserOverlay: boolean) => string | null;

type GenerateAiFn = (
  prompt: string,
  referenceImageIds: number[],
  geometryImageIds: number[],
  cadAssetIds: number[],
  viewportSnapshot: string | null,
  laserHighlights: AiLaserHighlight[],
  signal: AbortSignal,
) => Promise<void>;

interface ViewportBridgeParams {
  projectId: number;
  isOwner: boolean;
  selectedVersionId: number | null;
  selectedVersion: VersionDetail | null;
  previewVersion: VersionDetail | null;
  generateAiVersion: GenerateAiFn;
  applyCreatedVersion: (created: VersionDetail) => void;
  refreshCadAssets: () => Promise<void>;
  uploadThumbnail: (versionId: number, pngBlob: Blob) => Promise<void>;
}

interface ViewportBridgeValue {
  draftCode: string;
  setDraftCode: (nextCode: string) => void;
  committedCode: string;
  previewCode: string;
  hasUnsavedCode: boolean;
  canCaptureThumb: boolean;
  laserHighlights: AiLaserHighlight[];
  hasLaserStrokes: boolean;
  laserClearTick: number;
  droppedFile: File | null;
  dragActive: boolean;
  setLaserHighlights: (next: AiLaserHighlight[], hasStrokes: boolean) => void;
  clearLaserMarks: () => void;
  clearDroppedFile: () => void;
  handleDragEnter: (event: DragEvent<HTMLElement>) => void;
  handleDragOver: (event: DragEvent<HTMLElement>) => void;
  handleDragLeave: (event: DragEvent<HTMLElement>) => void;
  handleDrop: (event: DragEvent<HTMLElement>) => void;
  registerSnapshotCapture: (fn: SnapshotCaptureFn | null) => void;
  captureViewportSnapshot: (includeLaserOverlay: boolean) => string | null;
  scheduleSliderPreview: (nextCode: string) => void;
  handleFixWithAi: (request: AiFixRequest) => Promise<void>;
  handleThumbnailCaptured: (capturedVersionId: number, pngBlob: Blob) => void;
  handleGenerateAi: GenerateAiFn;
  handleApplyOrganicVersion: (version: VersionDetail, cadAsset: CadAssetMeta) => void;
}

const SLIDER_PREVIEW_DEBOUNCE_MS = 300;
const MAX_FIX_CAD_ASSET_IDS = 6;

function extractCadAssetIdsFromScad(scadCode: string): number[] {
  const cadRefs = extractCadAssetReferences(scadCode);
  const cadAssetIds: number[] = [];
  for (const ref of cadRefs) {
    if (!cadAssetIds.includes(ref.cadAssetId)) {
      cadAssetIds.push(ref.cadAssetId);
      if (cadAssetIds.length >= MAX_FIX_CAD_ASSET_IDS) {
        break;
      }
    }
  }
  return cadAssetIds;
}

function hasFileTransfer(event: DragEvent<HTMLElement>): boolean {
  const types = event.dataTransfer.types;
  for (const item of types) {
    if (item === 'Files') {
      return true;
    }
  }
  return false;
}

function hasOpenDialog(): boolean {
  return document.querySelector('[role="dialog"]') !== null;
}

function buildOpenEdgesFixPrompt(openEdgeCount: number): string {
  const edgeLabel =
    openEdgeCount === 1
      ? '1 open (non-manifold) edge'
      : `${openEdgeCount} open (non-manifold) edges`;
  return (
    `Fix the non-manifold mesh geometry in the current OpenSCAD code (the rendered STL currently has ${edgeLabel}) so the exported model is completely closed and watertight under OpenSCAD's Manifold backend, while preserving the intended 3D design and dimensions.\n\n`
    + 'To fix non-manifold edges in OpenSCAD:\n'
    + '- Eliminate coplanar or zero-thickness faces in union(), difference(), and intersection() by adding 0.05-0.1 mm overlaps on joined parts and extending subtracted cutouts past surfaces.\n'
    + '- Avoid self-intersecting 2D polygons, degenerate zero-area faces, and inconsistent face winding in polyhedron().\n'
    + '- NEVER wrap an imported mesh (`import("cad_<id>.stl")` / `import("cad_<id>.off")`) or any concave/detailed 3D model in `hull()` or `minkowski()` as a shortcut to close edges, because `hull()` collapses concave geometry into a convex block.\n'
    + '- OpenSCAD cannot repair triangle defects inside an external binary `.stl`/`.off` file — only repair OpenSCAD CSG overlaps, boolean cutouts, or `polyhedron()` definitions.\n'
    + '- Ensure every solid forms a clean, closed, watertight 3D volume.'
  );
}

function buildFloatingPartsFixPrompt(floatingIslandCount: number): string {
  const partLabel =
    floatingIslandCount === 1
      ? '1 disconnected floating part above the build plate'
      : `${floatingIslandCount} disconnected floating parts above the build plate`;
  return (
    `Fix the disconnected floating geometry in the current OpenSCAD code (the rendered model currently has ${partLabel}) so it prints cleanly as a single piece without mid-air islands, while preserving the intended 3D design and dimensions.\n\n`
    + 'To fix floating parts in OpenSCAD:\n'
    + '- Connect and fuse each floating part solidly to the main body with a 0.2-0.5 mm overlap (or add sturdy connecting bridges/ribs/base where appropriate), OR seat every separate part cleanly on the build plate at Z = 0.\n'
    + '- NEVER wrap an imported mesh (`import("cad_<id>.stl")` / `import("cad_<id>.off")`) or any concave/detailed 3D model in `hull()` or `minkowski()` as a shortcut to connect parts, because `hull()` collapses concave geometry into a convex block.\n'
    + '- Keep imported meshes intact and keep all joined solids watertight with no zero-thickness gaps.'
  );
}

function buildAiFixRequestPrompt(request: AiFixRequest): string {
  switch (request.kind) {
    case 'compileError':
      return buildAiFixPrompt(request.compileError);
    case 'openEdges':
      return buildOpenEdgesFixPrompt(request.openEdgeCount);
    case 'floatingParts':
      return buildFloatingPartsFixPrompt(request.floatingIslandCount);
  }
}

/**
 * Coordinates workspace-level state between ModelPreview, PromptPanel,
 * AssetsPanel, and CodePanel: draft code, debounced live Customizer previews,
 * multi-color 3D laser marks, viewport snapshot capture, workspace file drops,
 * and thumbnail/AI-fix helpers.
 */
export function useViewportBridge(params: ViewportBridgeParams): ViewportBridgeValue {
  const [draftCode, setDraftCodeState] = useState('');
  const [sliderPreviewCode, setSliderPreviewCode] = useState<string | null>(null);
  const [laserHighlights, setLaserHighlightsState] = useState<AiLaserHighlight[]>([]);
  const [hasLaserStrokes, setHasLaserStrokes] = useState(false);
  const [laserClearTick, setLaserClearTick] = useState(0);
  const [droppedFile, setDroppedFile] = useState<File | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const loadedSelectedVersionId =
    params.selectedVersion === null ? null : params.selectedVersion.versionId;
  const selectedScadCode = params.selectedVersion === null ? '' : params.selectedVersion.scadCode;
  const committedCode = params.previewVersion === null ? '' : params.previewVersion.scadCode;
  const hasUnsavedCode = draftCode !== selectedScadCode;
  const activeSliderPreview = hasUnsavedCode ? sliderPreviewCode : null;
  const previewCode = activeSliderPreview !== null ? activeSliderPreview : committedCode;

  const mountedRef = useRef(true);
  const attemptedThumbnailVersionIds = useRef<Set<number>>(new Set());
  const fixAbortRef = useRef<AbortController | null>(null);
  const snapshotCaptureRef = useRef<SnapshotCaptureFn | null>(null);
  const sliderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSliderCodeRef = useRef<string | null>(null);
  const dragDepthRef = useRef(0);
  const selectedScadCodeRef = useRef(selectedScadCode);
  selectedScadCodeRef.current = selectedScadCode;
  const previewCodeRef = useRef(previewCode);
  previewCodeRef.current = previewCode;
  const projectIdRef = useRef(params.projectId);
  projectIdRef.current = params.projectId;

  useEffect(() => {
    mountedRef.current = true;
    function resetDragOverlay(): void {
      dragDepthRef.current = 0;
      setDragActive(false);
    }
    // Capture-phase drop/dragend clears the workspace overlay even if an inner
    // dropzone (such as CadPanel) stops propagation on drop.
    window.addEventListener('drop', resetDragOverlay, true);
    window.addEventListener('dragend', resetDragOverlay, true);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('drop', resetDragOverlay, true);
      window.removeEventListener('dragend', resetDragOverlay, true);
    };
  }, []);

  const clearSliderTimer = useCallback((): void => {
    if (sliderTimerRef.current !== null) {
      clearTimeout(sliderTimerRef.current);
      sliderTimerRef.current = null;
    }
  }, []);

  const setLaserHighlights = useCallback(
    (next: AiLaserHighlight[], nextHasStrokes: boolean): void => {
      setLaserHighlightsState(next);
      setHasLaserStrokes(nextHasStrokes);
    },
    [],
  );

  const clearLaserMarks = useCallback((): void => {
    setLaserHighlightsState([]);
    setHasLaserStrokes(false);
    setLaserClearTick((current) => current + 1);
  }, []);

  const clearDroppedFile = useCallback((): void => {
    setDroppedFile(null);
  }, []);

  const handleDragEnter = useCallback(
    (event: DragEvent<HTMLElement>): void => {
      if (!params.isOwner || hasOpenDialog() || !hasFileTransfer(event)) {
        return;
      }
      event.preventDefault();
      dragDepthRef.current += 1;
      setDragActive(true);
    },
    [params.isOwner],
  );

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLElement>): void => {
      if (!params.isOwner || hasOpenDialog() || !hasFileTransfer(event)) {
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
    },
    [params.isOwner],
  );

  const handleDragLeave = useCallback(
    (): void => {
      if (!params.isOwner || dragDepthRef.current === 0) {
        return;
      }
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) {
        setDragActive(false);
      }
    },
    [params.isOwner],
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLElement>): void => {
      if (!params.isOwner || hasOpenDialog() || !hasFileTransfer(event)) {
        return;
      }
      event.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);
      const files = event.dataTransfer.files;
      if (files.length > 0) {
        setDroppedFile(files[0]);
      }
    },
    [params.isOwner],
  );

  // Key on loaded version ID + scadCode rather than the selectedVersion object
  // reference so background thumbnail uploads (which flip hasThumbnail on the
  // same version) never wipe unsaved CodeMirror edits or live slider drags.
  useEffect(() => {
    clearSliderTimer();
    pendingSliderCodeRef.current = null;
    setSliderPreviewCode(null);
    setDraftCodeState(selectedScadCode);
  }, [loadedSelectedVersionId, selectedScadCode, clearSliderTimer]);

  useEffect(() => {
    clearLaserMarks();
  }, [params.projectId, params.selectedVersionId, clearLaserMarks]);

  useEffect(() => {
    dragDepthRef.current = 0;
    setDragActive(false);
    setDroppedFile(null);
    attemptedThumbnailVersionIds.current = new Set();
    return () => {
      clearSliderTimer();
      if (fixAbortRef.current !== null) {
        fixAbortRef.current.abort();
        fixAbortRef.current = null;
      }
    };
  }, [params.projectId, params.isOwner, clearSliderTimer]);

  const setDraftCode = useCallback(
    (nextCode: string): void => {
      setDraftCodeState(nextCode);
      pendingSliderCodeRef.current = null;
      if (nextCode === selectedScadCodeRef.current) {
        clearSliderTimer();
        setSliderPreviewCode(null);
        return;
      }
      queueMicrotask(() => {
        if (!mountedRef.current) {
          return;
        }
        if (pendingSliderCodeRef.current !== nextCode) {
          clearSliderTimer();
        }
      });
    },
    [clearSliderTimer],
  );

  const scheduleSliderPreview = useCallback(
    (nextCode: string): void => {
      pendingSliderCodeRef.current = nextCode;
      clearSliderTimer();
      if (nextCode === selectedScadCodeRef.current) {
        setSliderPreviewCode(null);
        return;
      }
      sliderTimerRef.current = setTimeout(() => {
        sliderTimerRef.current = null;
        setSliderPreviewCode(nextCode);
      }, SLIDER_PREVIEW_DEBOUNCE_MS);
    },
    [clearSliderTimer],
  );

  const registerSnapshotCapture = useCallback((fn: SnapshotCaptureFn | null): void => {
    snapshotCaptureRef.current = fn;
  }, []);

  const captureViewportSnapshot = useCallback((includeLaserOverlay: boolean): string | null => {
    const captureFn = snapshotCaptureRef.current;
    if (captureFn === null) {
      return null;
    }
    return captureFn(includeLaserOverlay);
  }, []);

  const handleFixWithAi = useCallback(
    (request: AiFixRequest): Promise<void> => {
      if (fixAbortRef.current !== null) {
        fixAbortRef.current.abort();
      }
      fixAbortRef.current = new AbortController();
      const viewportSnapshot =
        request.kind === 'compileError' ? null : captureViewportSnapshot(false);
      const cadAssetIds = extractCadAssetIdsFromScad(previewCodeRef.current);
      return params.generateAiVersion(
        buildAiFixRequestPrompt(request),
        [],
        [],
        cadAssetIds,
        viewportSnapshot,
        [],
        fixAbortRef.current.signal,
      );
    },
    [params.generateAiVersion, captureViewportSnapshot],
  );

  const handleGenerateAi = useCallback<GenerateAiFn>(
    async (
      prompt,
      referenceImageIds,
      geometryImageIds,
      cadAssetIds,
      viewportSnapshot,
      highlights,
      signal,
    ): Promise<void> => {
      const targetProjectId = params.projectId;
      await params.generateAiVersion(
        prompt,
        referenceImageIds,
        geometryImageIds,
        cadAssetIds,
        viewportSnapshot,
        highlights,
        signal,
      );
      if (projectIdRef.current === targetProjectId) {
        clearLaserMarks();
      }
    },
    [params.projectId, params.generateAiVersion, clearLaserMarks],
  );

  const handleThumbnailCaptured = useCallback(
    (capturedVersionId: number, pngBlob: Blob): void => {
      attemptedThumbnailVersionIds.current.add(capturedVersionId);
      const targetProjectId = params.projectId;
      void params.uploadThumbnail(capturedVersionId, pngBlob).then(() => {
        if (
          projectIdRef.current === targetProjectId
          && extractCadAssetReferences(previewCodeRef.current).length > 0
        ) {
          void params.refreshCadAssets();
        }
      });
    },
    [params.projectId, params.uploadThumbnail, params.refreshCadAssets],
  );

  const handleApplyOrganicVersion = useCallback(
    (version: VersionDetail, _cadAsset: CadAssetMeta): void => {
      params.applyCreatedVersion(version);
      void params.refreshCadAssets();
      clearLaserMarks();
    },
    [params.applyCreatedVersion, params.refreshCadAssets, clearLaserMarks],
  );

  const canCaptureThumb =
    params.isOwner
    && activeSliderPreview === null
    && params.previewVersion !== null
    && !params.previewVersion.hasThumbnail
    && !attemptedThumbnailVersionIds.current.has(params.previewVersion.versionId);

  return {
    draftCode,
    setDraftCode,
    committedCode,
    previewCode,
    hasUnsavedCode,
    canCaptureThumb,
    laserHighlights,
    hasLaserStrokes,
    laserClearTick,
    droppedFile,
    dragActive,
    setLaserHighlights,
    clearLaserMarks,
    clearDroppedFile,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    registerSnapshotCapture,
    captureViewportSnapshot,
    scheduleSliderPreview,
    handleFixWithAi,
    handleThumbnailCaptured,
    handleGenerateAi,
    handleApplyOrganicVersion,
  };
}
