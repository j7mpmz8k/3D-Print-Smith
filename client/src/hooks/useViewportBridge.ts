import { useCallback, useEffect, useRef, useState } from 'react';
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
  previewCode: string;
  hasUnsavedCode: boolean;
  canCaptureThumb: boolean;
  laserHighlights: AiLaserHighlight[];
  laserClearTick: number;
  setLaserHighlights: (next: AiLaserHighlight[]) => void;
  clearLaserMarks: () => void;
  registerSnapshotCapture: (fn: SnapshotCaptureFn | null) => void;
  captureViewportSnapshot: (includeLaserOverlay: boolean) => string | null;
  scheduleSliderPreview: (nextCode: string) => void;
  handleFixWithAi: (compileError: string) => Promise<void>;
  handleThumbnailCaptured: (capturedVersionId: number, pngBlob: Blob) => void;
  handleGenerateAi: GenerateAiFn;
}

const SLIDER_PREVIEW_DEBOUNCE_MS = 300;

/**
 * Coordinates workspace-level state between ModelPreview, PromptPanel, and
 * CodePanel: draft code, debounced live parameter slider previews, multi-color
 * 3D laser marks, viewport snapshot capture, and thumbnail/AI-fix helpers.
 */
export function useViewportBridge(params: ViewportBridgeParams): ViewportBridgeValue {
  const [draftCode, setDraftCode] = useState('');
  const [sliderPreviewCode, setSliderPreviewCode] = useState<string | null>(null);
  const [laserHighlights, setLaserHighlights] = useState<AiLaserHighlight[]>([]);
  const [laserClearTick, setLaserClearTick] = useState(0);

  const attemptedThumbnailVersionIds = useRef<Set<number>>(new Set());
  const fixAbortRef = useRef<AbortController | null>(null);
  const snapshotCaptureRef = useRef<SnapshotCaptureFn | null>(null);
  const sliderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const projectIdRef = useRef(params.projectId);
  projectIdRef.current = params.projectId;

  const clearSliderTimer = useCallback((): void => {
    if (sliderTimerRef.current !== null) {
      clearTimeout(sliderTimerRef.current);
      sliderTimerRef.current = null;
    }
  }, []);

  const clearLaserMarks = useCallback((): void => {
    setLaserHighlights([]);
    setLaserClearTick((current) => current + 1);
  }, []);

  useEffect(() => {
    clearSliderTimer();
    setSliderPreviewCode(null);
    setDraftCode(params.selectedVersion === null ? '' : params.selectedVersion.scadCode);
  }, [params.selectedVersion, clearSliderTimer]);

  useEffect(() => {
    clearLaserMarks();
  }, [params.projectId, params.selectedVersionId, clearLaserMarks]);

  useEffect(() => {
    attemptedThumbnailVersionIds.current = new Set();
    return () => {
      clearSliderTimer();
      if (fixAbortRef.current !== null) {
        fixAbortRef.current.abort();
        fixAbortRef.current = null;
      }
    };
  }, [params.projectId, clearSliderTimer]);

  const scheduleSliderPreview = useCallback(
    (nextCode: string): void => {
      clearSliderTimer();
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

  const selectedScadCode = params.selectedVersion === null ? '' : params.selectedVersion.scadCode;
  const basePreviewCode = params.previewVersion === null ? '' : params.previewVersion.scadCode;
  const previewCode = sliderPreviewCode !== null ? sliderPreviewCode : basePreviewCode;
  const hasUnsavedCode = draftCode !== selectedScadCode;
  const canCaptureThumb =
    params.isOwner
    && sliderPreviewCode === null
    && params.previewVersion !== null
    && !params.previewVersion.hasThumbnail
    && !attemptedThumbnailVersionIds.current.has(params.previewVersion.versionId);

  return {
    draftCode,
    setDraftCode,
    previewCode,
    hasUnsavedCode,
    canCaptureThumb,
    laserHighlights,
    laserClearTick,
    setLaserHighlights,
    clearLaserMarks,
    registerSnapshotCapture,
    captureViewportSnapshot,
    scheduleSliderPreview,
    handleFixWithAi,
    handleThumbnailCaptured,
    handleGenerateAi,
  };
}
