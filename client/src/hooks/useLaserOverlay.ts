import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject, PointerEvent as ReactPointerEvent, RefObject } from 'react';
import type { AiLaserHighlight, LaserColor } from '../api/aiApi';
import { aggregateLaserHighlights, drawLaserCanvas } from '../lib/laserUtils';
import type { LaserHit3d, LaserPoint2d, LaserStroke } from '../lib/laserUtils';

const MIN_STROKE_STEP_NORM = 0.002;

export interface LaserSceneBridge {
  captureSnapshot: (laserCanvas: HTMLCanvasElement | null) => string | null;
  raycastSurfacePoint: (nx: number, ny: number) => LaserHit3d | null;
}

interface UseLaserOverlayParams {
  laserActive: boolean;
  laserClearTick: number;
  scadCode: string;
  viewportRef: RefObject<HTMLDivElement>;
  sceneBridgeRef: MutableRefObject<LaserSceneBridge | null>;
  onLaserHighlightsChange: (highlights: AiLaserHighlight[], hasStrokes: boolean) => void;
  onRegisterSnapshotCapture: (
    fn: ((includeLaserOverlay: boolean) => string | null) | null,
  ) => void;
}

interface UseLaserOverlayResult {
  laserCanvasRef: RefObject<HTMLCanvasElement>;
  laserColor: LaserColor;
  strokeCount: number;
  highlightedPointCount: number;
  setLaserColor: (color: LaserColor) => void;
  undoLaserStroke: () => void;
  clearLaserStrokesIfPresent: () => void;
  handleLaserPointerDown: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
  handleLaserPointerMove: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
  finishLaserStroke: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
}

/**
 * Owns the 2D laser annotation canvas overlay, DPR resize sync, pointer stroke
 * recording/raycasting, AI highlight aggregation, and snapshot capture bridging.
 */
export function useLaserOverlay(params: UseLaserOverlayParams): UseLaserOverlayResult {
  const [laserColor, setLaserColor] = useState<LaserColor>('red');
  const [laserStrokes, setLaserStrokes] = useState<LaserStroke[]>([]);

  const laserCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const laserStrokesRef = useRef<LaserStroke[]>([]);
  laserStrokesRef.current = laserStrokes;
  const activeStrokeRef = useRef<LaserStroke | null>(null);
  const drawingPointerIdRef = useRef<number | null>(null);
  const onLaserHighlightsChangeRef = useRef(params.onLaserHighlightsChange);
  onLaserHighlightsChangeRef.current = params.onLaserHighlightsChange;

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

  const undoLaserStroke = useCallback((): void => {
    setLaserStrokes((current) => current.slice(0, -1));
  }, []);

  useEffect(() => {
    clearLaserStrokesIfPresent();
  }, [params.laserClearTick, params.scadCode, clearLaserStrokesIfPresent]);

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
  }, [laserStrokes, params.laserActive, redrawLaserOverlay]);

  useEffect(() => {
    const viewport = params.viewportRef.current;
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
  }, [params.viewportRef, redrawLaserOverlay, clearLaserStrokesIfPresent]);

  const registerSnapshotCapture = params.onRegisterSnapshotCapture;
  const sceneBridgeRef = params.sceneBridgeRef;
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
  }, [registerSnapshotCapture, sceneBridgeRef]);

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
    if (!params.laserActive || event.button !== 0) {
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
    if (!params.laserActive || activeStroke === null || drawingPointerIdRef.current !== event.pointerId) {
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

  let highlightedPointCount = 0;
  for (const highlight of laserHighlights) {
    highlightedPointCount += highlight.pointCount;
  }

  return {
    laserCanvasRef,
    laserColor,
    strokeCount: laserStrokes.length,
    highlightedPointCount,
    setLaserColor,
    undoLaserStroke,
    clearLaserStrokesIfPresent,
    handleLaserPointerDown,
    handleLaserPointerMove,
    finishLaserStroke,
  };
}
