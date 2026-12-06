import type {
  RenderWorkerRequest,
  RenderWorkerResponse,
  WorkerImageAsset,
} from '../workers/openscadWorker';
import { ApiError, fetchBytes } from '../api/httpClient';

interface RenderResult {
  stl: ArrayBuffer;
  log: string;
}

interface ImageRef {
  imageId: number;
  filename: string;
}

interface PendingTask {
  requestId: number;
  scadCode: string;
  superseded: boolean;
  abortController: AbortController;
  resolve: (result: RenderResult) => void;
  reject: (error: Error) => void;
}

// Must stay in lockstep with server/services/scadParser.ts so the client only
// fetches assets the server also derives: anchored against path/dot prefixes
// (`subdir/img_3.png`), glued identifiers (`myimg_3.png`), invalid ids
// (`img_0.png`), suffixed names (`img_7.png_backup`), and ids beyond the
// Postgres integer max 2147483647 (which would otherwise fetch
// `/api/images/Infinity` on long digit runs).
const IMAGE_REF_PATTERN = /(?<![a-zA-Z0-9_./-])img_([1-9]\d*)\.png(?![a-zA-Z0-9_.-])/g;
const MAX_IMAGE_ID = 2147483647;

// Same-length comment masking, identical to ScadParser: `//` line comments and
// `/* ... */` block comments are blanked out while `"..."` string literals
// (with `\"` / `\\` escapes) are preserved verbatim, so commented-out image
// references are never fetched and string arguments still match.
function maskComments(scadCode: string): string {
  const chars = scadCode.split('');
  let index = 0;
  while (index < chars.length) {
    const char = chars[index];
    const next = index + 1 < chars.length ? chars[index + 1] : '';
    if (char === '/' && next === '/') {
      while (index < chars.length && chars[index] !== '\n') {
        chars[index] = ' ';
        index += 1;
      }
    } else if (char === '/' && next === '*') {
      chars[index] = ' ';
      chars[index + 1] = ' ';
      index += 2;
      while (index < chars.length) {
        if (chars[index] === '*' && index + 1 < chars.length && chars[index + 1] === '/') {
          chars[index] = ' ';
          chars[index + 1] = ' ';
          index += 2;
          break;
        }
        if (chars[index] !== '\n') {
          chars[index] = ' ';
        }
        index += 1;
      }
    } else if (char === '"') {
      index += 1;
      while (index < chars.length && chars[index] !== '"') {
        if (chars[index] === '\\') {
          index += 1;
        }
        index += 1;
      }
      index += 1;
    } else {
      index += 1;
    }
  }
  return chars.join('');
}

function extractImageReferences(scadCode: string): ImageRef[] {
  const masked = maskComments(scadCode);
  const seen = new Set<number>();
  const refs: ImageRef[] = [];
  for (const match of masked.matchAll(IMAGE_REF_PATTERN)) {
    const imageId = Number(match[1]);
    if (imageId > MAX_IMAGE_ID || seen.has(imageId)) {
      continue;
    }
    seen.add(imageId);
    refs.push({ imageId, filename: `img_${imageId}.png` });
  }
  return refs;
}

function toRenderError(err: unknown): RenderError {
  if (err instanceof RenderError) {
    return err;
  }
  if (err instanceof Error) {
    return new RenderError(err.message, '');
  }
  return new RenderError('Failed to load images', '');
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
 * Coordinates Web Worker compilation of OpenSCAD code and referenced PNG assets.
 * Automatically supersedes older in-flight requests when a newer render arrives.
 */
export class OpenScadRenderer {
  private worker: Worker | null = null;
  private disposed = false;
  private nextRequestId = 0;
  private activeTask: PendingTask | null = null;
  private queuedTask: PendingTask | null = null;

  render(scadCode: string): Promise<RenderResult> {
    if (this.disposed) {
      return Promise.reject(new RenderCancelledError());
    }

    this.nextRequestId += 1;
    const requestId = this.nextRequestId;

    if (this.activeTask !== null) {
      this.cancelTask(this.activeTask);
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

    if (this.worker !== null) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  private cancelTask(task: PendingTask): void {
    if (!task.superseded) {
      task.superseded = true;
      task.abortController.abort();
      task.reject(new RenderCancelledError());
    }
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

      this.activeTask = null;
      if (!this.disposed && !task.superseded) {
        if (response.ok) {
          task.resolve({ stl: response.stl, log: response.log });
        } else {
          task.reject(new RenderError(response.error, response.log));
        }
      }

      this.flushQueue();
    };

    worker.onerror = (event: ErrorEvent) => {
      const failed = this.activeTask;
      this.activeTask = null;
      worker.terminate();
      if (this.worker === worker) {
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

  private async fetchImages(scadCode: string, signal: AbortSignal): Promise<WorkerImageAsset[]> {
    const refs = extractImageReferences(scadCode);
    const assets: WorkerImageAsset[] = [];

    for (const ref of refs) {
      let bytes: Uint8Array;
      try {
        bytes = await fetchBytes(`/api/images/${ref.imageId}`, signal);
      } catch (err) {
        if (err instanceof ApiError) {
          throw new RenderError(`Failed to load image ${ref.filename} (HTTP ${err.status})`, '');
        }
        throw err;
      }
      // fetchBytes always wraps a freshly allocated ArrayBuffer, so the view
      // covers its whole buffer and that buffer is a transferable ArrayBuffer.
      assets.push({ filename: ref.filename, bytes: bytes.buffer as ArrayBuffer });
    }

    return assets;
  }

  private async startTask(task: PendingTask): Promise<void> {
    this.activeTask = task;

    let images: WorkerImageAsset[];
    try {
      images = await this.fetchImages(task.scadCode, task.abortController.signal);
    } catch (err) {
      if (this.activeTask === task) {
        this.activeTask = null;
      }
      if (!this.disposed && !task.superseded) {
        task.reject(toRenderError(err));
      }
      this.flushQueue();
      return;
    }

    if (this.disposed || task.superseded) {
      if (this.activeTask === task) {
        this.activeTask = null;
      }
      this.flushQueue();
      return;
    }

    const worker = this.ensureWorker();
    const request: RenderWorkerRequest = {
      requestId: task.requestId,
      scadCode: task.scadCode,
      images,
    };

    const transfers: Transferable[] = [];
    for (const image of images) {
      transfers.push(image.bytes);
    }

    worker.postMessage(request, transfers);
  }
}
