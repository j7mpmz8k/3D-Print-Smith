import { useCallback, useEffect, useRef, useState } from 'react';
import type { DragEvent } from 'react';
import type { AiLaserHighlight } from '../api/aiApi';
import type { VersionDetail } from '../api/versionsApi';
import { buildAiFixPrompt } from '../lib/projectPageUtils';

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
  handleFixWithAi: (compileError: string) => Promise<void>;
  handleThumbnailCaptured: (capturedVersionId: number, pngBlob: Blob) => void;
  handleGenerateAi: GenerateAiFn;
}

const SLIDER_PREVIEW_DEBOUNCE_MS = 300;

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

  const mountedRef = useRef(true);
  const attemptedThumbnailVersionIds = useRef<Set<number>>(new Set());
  const fixAbortRef = useRef<AbortController | null>(null);
  const snapshotCaptureRef = useRef<SnapshotCaptureFn | null>(null);
  const sliderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSliderCodeRef = useRef<string | null>(null);
  const dragDepthRef = useRef(0);
  const selectedScadCodeRef = useRef(selectedScadCode);
  selectedScadCodeRef.current = selectedScadCode;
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
    (compileError: string): Promise<void> => {
      if (fixAbortRef.current !== null) {
        fixAbortRef.current.abort();
      }
      fixAbortRef.current = new AbortController();
      return params.generateAiVersion(
        buildAiFixPrompt(compileError),
        [],
        [],
        [],
        null,
        [],
        fixAbortRef.current.signal,
      );
    },
    [params.generateAiVersion],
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
      void params.uploadThumbnail(capturedVersionId, pngBlob);
    },
    [params.uploadThumbnail],
  );

  const hasUnsavedCode = draftCode !== selectedScadCode;
  const activeSliderPreview = hasUnsavedCode ? sliderPreviewCode : null;
  const previewCode = activeSliderPreview !== null ? activeSliderPreview : committedCode;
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
  };
}
