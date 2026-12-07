import type {
  RenderWorkerRequest,
  RenderWorkerResponse,
  WorkerAsset,
} from '../workers/openscadWorker';
import { getCadAssetUrl } from '../api/cadAssetsApi';
import { ApiError, fetchBytes } from '../api/httpClient';
import { extractCadAssetReferences } from './scadCadRefs';
import { extractImageReferences } from './scadImageRefs';

interface RenderResult {
  stl: ArrayBuffer;
  log: string;
}

interface PendingTask {
  requestId: number;
  scadCode: string;
  superseded: boolean;
  inWorker: boolean;
  timeoutId: ReturnType<typeof setTimeout> | null;
  abortController: AbortController;
  resolve: (result: RenderResult) => void;
  reject: (error: Error) => void;
}

const RENDER_TIMEOUT_MS = 60000;
const RENDER_TIMEOUT_MESSAGE = 'OpenSCAD render timed out after 60 seconds';
const IDLE_WORKER_TERMINATE_MS = 30000;
const MAX_COMPILES_PER_WORKER = 15;

function toTransferableArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function toRenderError(err: unknown): RenderError {
  if (err instanceof RenderError) {
    return err;
  }
  if (err instanceof Error) {
    return new RenderError(err.message, '');
  }
  return new RenderError('Failed to load render assets', '');
}

export class RenderError extends Error {
  log: string;

  constructor(message: string, log: string) {
    super(message);
    this.name = 'RenderError';
    this.log = log;
  }
}

export class RenderCancelledError extends Error {
  constructor() {
    super('OpenSCAD render cancelled');
    this.name = 'RenderCancelledError';
  }
}

/**
 * Coordinates Web Worker compilation of OpenSCAD code along with referenced
 * PNG images (`img_<id>.png`) and CAD assets (`cad_<id>.(stl|svg|dxf|off)`).
 * Automatically supersedes older in-flight requests when a newer render arrives.
 */
export class OpenScadRenderer {
  private worker: Worker | null = null;
  private disposed = false;
  private nextRequestId = 0;
  private activeTask: PendingTask | null = null;
  private queuedTask: PendingTask | null = null;
  private idleTimerId: ReturnType<typeof setTimeout> | null = null;
  private workerCompileCount = 0;

  render(scadCode: string): Promise<RenderResult> {
    if (this.disposed) {
      return Promise.reject(new RenderCancelledError());
    }

    this.nextRequestId += 1;
    const requestId = this.nextRequestId;

    if (this.activeTask !== null) {
      const previousTask = this.activeTask;
      this.cancelTask(previousTask);
      if (previousTask.inWorker) {
        this.terminateWorker();
        this.activeTask = null;
      }
    }

    if (this.queuedTask !== null) {
      this.cancelTask(this.queuedTask);
      this.queuedTask = null;
    }

    return new Promise<RenderResult>((resolve, reject) => {
      const task: PendingTask = {
        requestId,
        scadCode,
        superseded: false,
        inWorker: false,
        timeoutId: null,
        abortController: new AbortController(),
        resolve,
        reject,
      };

      if (this.activeTask === null) {
        void this.startTask(task);
      } else {
        this.queuedTask = task;
      }
    });
  }

  /**
   * Aborts any in-flight asset fetch, terminates the active worker, clears the
   * worker timeout, and rejects pending renders with `RenderCancelledError` so
   * the next `render()` spawns a fresh worker immediately.
   */
  cancelRender(): void {
    if (this.disposed) {
      return;
    }

    if (this.activeTask !== null) {
      const task = this.activeTask;
      this.activeTask = null;
      this.cancelTask(task);
    }

    if (this.queuedTask !== null) {
      const queued = this.queuedTask;
      this.queuedTask = null;
      this.cancelTask(queued);
    }

    this.terminateWorker();
  }

  dispose(): void {
    this.disposed = true;

    if (this.activeTask !== null) {
      this.cancelTask(this.activeTask);
      this.activeTask = null;
    }

    if (this.queuedTask !== null) {
      this.cancelTask(this.queuedTask);
      this.queuedTask = null;
    }

    this.terminateWorker();
  }

  private clearTaskTimeout(task: PendingTask): void {
    if (task.timeoutId !== null) {
      clearTimeout(task.timeoutId);
      task.timeoutId = null;
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimerId !== null) {
      clearTimeout(this.idleTimerId);
      this.idleTimerId = null;
    }
  }

  private scheduleIdleWorkerTermination(): void {
    this.clearIdleTimer();
    if (
      this.disposed
      || this.worker === null
      || this.activeTask !== null
      || this.queuedTask !== null
    ) {
      return;
    }
    this.idleTimerId = setTimeout(() => {
      this.idleTimerId = null;
      if (this.activeTask === null && this.queuedTask === null) {
        this.terminateWorker();
      }
    }, IDLE_WORKER_TERMINATE_MS);
  }

  private terminateWorker(): void {
    this.clearIdleTimer();
    this.workerCompileCount = 0;
    if (this.worker !== null) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  private cancelTask(task: PendingTask): void {
    this.clearTaskTimeout(task);
    if (!task.superseded) {
      task.superseded = true;
      task.abortController.abort();
      task.reject(new RenderCancelledError());
    }
  }

  private handleTaskTimeout(task: PendingTask): void {
    task.timeoutId = null;
    if (this.activeTask !== task) {
      return;
    }

    this.activeTask = null;
    this.terminateWorker();

    if (!this.disposed && !task.superseded) {
      task.reject(new RenderError(RENDER_TIMEOUT_MESSAGE, ''));
    }

    this.flushQueue();
  }

  private ensureWorker(): Worker {
    if (this.worker !== null) {
      return this.worker;
    }

    const worker = new Worker(new URL('../workers/openscadWorker.ts', import.meta.url), {
      type: 'module',
    });

    worker.onmessage = (event: MessageEvent<RenderWorkerResponse>) => {
      const response = event.data;
      const task = this.activeTask;
      if (task === null || task.requestId !== response.requestId) {
        return;
      }

      this.clearTaskTimeout(task);
      this.activeTask = null;
      this.workerCompileCount += 1;
      if (!this.disposed && !task.superseded) {
        if (response.ok) {
          task.resolve({ stl: response.stl, log: response.log });
        } else {
          task.reject(new RenderError(response.error, response.log));
        }
      }

      if (this.workerCompileCount >= MAX_COMPILES_PER_WORKER) {
        this.terminateWorker();
      }

      this.flushQueue();
      if (this.activeTask === null && this.queuedTask === null) {
        this.scheduleIdleWorkerTermination();
      }
    };

    worker.onerror = (event: ErrorEvent) => {
      const failed = this.activeTask;
      if (failed !== null) {
        this.clearTaskTimeout(failed);
      }
      this.activeTask = null;
      worker.terminate();
      if (this.worker === worker) {
        this.clearIdleTimer();
        this.workerCompileCount = 0;
        this.worker = null;
      }

      if (failed !== null && !this.disposed && !failed.superseded) {
        const message = event.message.length > 0 ? event.message : 'OpenSCAD worker failed';
        failed.reject(new RenderError(message, ''));
      }

      this.flushQueue();
    };

    this.worker = worker;
    return worker;
  }

  private flushQueue(): void {
    if (this.disposed || this.activeTask !== null || this.queuedTask === null) {
      return;
    }

    const nextTask = this.queuedTask;
    this.queuedTask = null;
    void this.startTask(nextTask);
  }

  private async fetchAssets(scadCode: string, signal: AbortSignal): Promise<WorkerAsset[]> {
    const imageRefs = extractImageReferences(scadCode);
    const cadRefs = extractCadAssetReferences(scadCode);
    const assets: WorkerAsset[] = [];

    for (const ref of imageRefs) {
      let bytes: Uint8Array;
      try {
        bytes = await fetchBytes(`/api/images/${ref.imageId}`, signal);
      } catch (err) {
        if (err instanceof ApiError) {
          throw new RenderError(`Failed to load image ${ref.filename} (HTTP ${err.status})`, '');
        }
        throw err;
      }
      assets.push({ filename: ref.filename, bytes: toTransferableArrayBuffer(bytes) });
    }

    for (const ref of cadRefs) {
      let bytes: Uint8Array;
      try {
        bytes = await fetchBytes(getCadAssetUrl(ref.cadAssetId), signal);
      } catch (err) {
        if (err instanceof ApiError) {
          throw new RenderError(
            `Failed to load CAD asset ${ref.filename} (HTTP ${err.status})`,
            '',
          );
        }
        throw err;
      }
      assets.push({ filename: ref.filename, bytes: toTransferableArrayBuffer(bytes) });
    }

    return assets;
  }

  private async startTask(task: PendingTask): Promise<void> {
    this.clearIdleTimer();
    this.activeTask = task;

    let assets: WorkerAsset[];
    try {
      assets = await this.fetchAssets(task.scadCode, task.abortController.signal);
    } catch (err) {
      if (this.activeTask === task) {
        this.activeTask = null;
      }
      if (!this.disposed && !task.superseded) {
        task.reject(toRenderError(err));
      }
      this.flushQueue();
      if (this.activeTask === null && this.queuedTask === null) {
        this.scheduleIdleWorkerTermination();
      }
      return;
    }

    if (this.disposed || task.superseded) {
      if (this.activeTask === task) {
        this.activeTask = null;
      }
      this.flushQueue();
      if (this.activeTask === null && this.queuedTask === null) {
        this.scheduleIdleWorkerTermination();
      }
      return;
    }

    const worker = this.ensureWorker();
    const request: RenderWorkerRequest = {
      requestId: task.requestId,
      scadCode: task.scadCode,
      assets,
    };

    const transfers: Transferable[] = [];
    for (const asset of assets) {
      transfers.push(asset.bytes);
    }

    task.inWorker = true;
    worker.postMessage(request, transfers);
    task.timeoutId = setTimeout(() => {
      this.handleTaskTimeout(task);
    }, RENDER_TIMEOUT_MS);
  }
}
