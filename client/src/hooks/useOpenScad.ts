import { useCallback, useEffect, useRef, useState } from 'react';
import {
  OpenScadRenderer,
  RenderCancelledError,
  RenderError,
} from '../lib/openScadRenderer';

const ELAPSED_UPDATE_INTERVAL_MS = 100;

type OpenScadRenderStatus = 'idle' | 'rendering' | 'success' | 'error' | 'cancelled';

interface OpenScadState {
  status: OpenScadRenderStatus;
  stl: ArrayBuffer | null;
  // The exact code the displayed STL was compiled from, or null when nothing
  // has been rendered yet. Consumers compare it against the current code to
  // prove the mesh on screen belongs to the code they are looking at.
  renderedCode: string | null;
  error: string | null;
  log: string;
}

const INITIAL_STATE: OpenScadState = {
  status: 'idle',
  stl: null,
  renderedCode: null,
  error: null,
  log: '',
};

interface UseOpenScadResult {
  status: OpenScadRenderStatus;
  stl: ArrayBuffer | null;
  renderedCode: string | null;
  error: string | null;
  log: string;
  elapsedMs: number;
  cancelRender: () => void;
  retryRender: () => void;
}

/**
 * Compiles OpenSCAD code in a background Web Worker whenever `scadCode` changes,
 * preserving the last successful STL and the code that produced it across
 * re-renders, cancellations, and errors.
 */
export function useOpenScad(scadCode: string): UseOpenScadResult {
  const [state, setState] = useState<OpenScadState>(INITIAL_STATE);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [retryTick, setRetryTick] = useState(0);
  const rendererRef = useRef<OpenScadRenderer | null>(null);

  useEffect(() => {
    const renderer = new OpenScadRenderer();
    rendererRef.current = renderer;
    return () => {
      renderer.dispose();
      rendererRef.current = null;
    };
  }, []);

  useEffect(() => {
    const renderer = rendererRef.current;
    if (scadCode.trim().length === 0) {
      if (renderer !== null) {
        renderer.cancelRender();
      }
      setState(INITIAL_STATE);
      return;
    }

    if (renderer === null) {
      return;
    }

    let cancelled = false;
    setState((current) => ({
      status: 'rendering',
      stl: current.stl,
      renderedCode: current.renderedCode,
      error: null,
      log: current.log,
    }));

    renderer
      .render(scadCode)
      .then((result) => {
        if (cancelled) {
          return;
        }
        setState({
          status: 'success',
          stl: result.stl,
          renderedCode: scadCode,
          error: null,
          log: result.log,
        });
      })
      .catch((err: unknown) => {
        if (cancelled || err instanceof RenderCancelledError) {
          return;
        }
        const message = err instanceof Error ? err.message : 'OpenSCAD compilation failed';
        const log = err instanceof RenderError ? err.log : '';
        setState((current) => ({
          status: 'error',
          stl: current.stl,
          renderedCode: current.renderedCode,
          error: message,
          log,
        }));
      });

    return () => {
      cancelled = true;
    };
  }, [scadCode, retryTick]);

  useEffect(() => {
    if (state.status !== 'rendering') {
      setElapsedMs(0);
      return;
    }

    const startedAt = Date.now();
    setElapsedMs(0);
    const intervalId = setInterval(() => {
      setElapsedMs(Date.now() - startedAt);
    }, ELAPSED_UPDATE_INTERVAL_MS);

    return () => {
      clearInterval(intervalId);
    };
  }, [state.status, scadCode, retryTick]);

  const cancelRender = useCallback((): void => {
    const renderer = rendererRef.current;
    if (renderer !== null) {
      renderer.cancelRender();
    }
    setElapsedMs(0);
    setState((current) => {
      if (current.status !== 'rendering') {
        return current;
      }
      return {
        status: 'cancelled',
        stl: current.stl,
        renderedCode: current.renderedCode,
        error: null,
        log: current.log,
      };
    });
  }, []);

  const retryRender = useCallback((): void => {
    setRetryTick((current) => current + 1);
  }, []);

  return {
    status: state.status,
    stl: state.stl,
    renderedCode: state.renderedCode,
    error: state.error,
    log: state.log,
    elapsedMs,
    cancelRender,
    retryRender,
  };
}
