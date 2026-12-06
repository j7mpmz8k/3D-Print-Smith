import { useEffect, useRef, useState } from 'react';
import {
  OpenScadRenderer,
  RenderCancelledError,
  RenderError,
} from '../lib/openScadRenderer';

export type OpenScadRenderStatus = 'idle' | 'rendering' | 'success' | 'error';

export interface OpenScadState {
  status: OpenScadRenderStatus;
  stl: ArrayBuffer | null;
  error: string | null;
  log: string;
}

const INITIAL_STATE: OpenScadState = {
  status: 'idle',
  stl: null,
  error: null,
  log: '',
};

/**
 * Compiles OpenSCAD code in a background Web Worker whenever `scadCode` changes,
 * preserving the last successful STL across re-renders and errors.
 */
export function useOpenScad(scadCode: string): OpenScadState {
  const [state, setState] = useState<OpenScadState>(INITIAL_STATE);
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
    if (scadCode.trim().length === 0) {
      setState(INITIAL_STATE);
      return;
    }

    const renderer = rendererRef.current;
    if (renderer === null) {
      return;
    }

    let cancelled = false;
    setState((current) => ({
      status: 'rendering',
      stl: current.stl,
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
          error: message,
          log,
        }));
      });

    return () => {
      cancelled = true;
    };
  }, [scadCode]);

  return state;
}
