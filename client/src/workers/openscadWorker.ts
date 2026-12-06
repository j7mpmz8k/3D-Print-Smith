import OpenSCAD from '@lofcz/openscad-wasm';

export interface WorkerImageAsset {
  filename: string;
  bytes: ArrayBuffer;
}

export interface RenderWorkerRequest {
  requestId: number;
  scadCode: string;
  images: WorkerImageAsset[];
}

export type RenderWorkerResponse =
  | {
      requestId: number;
      ok: true;
      stl: ArrayBuffer;
      log: string;
    }
  | {
      requestId: number;
      ok: false;
      error: string;
      log: string;
    };

interface WorkerScope {
  onmessage: ((event: MessageEvent<RenderWorkerRequest>) => void) | null;
  postMessage: (message: RenderWorkerResponse, transfer: Transferable[]) => void;
}

const LOCALIZATION_NOISE = "Could not initialize localization (application path is '/').";

function sanitizeFilename(filename: string): string {
  const parts = filename.split('/');
  return parts[parts.length - 1];
}

function formatErrorText(stderrLines: string[], thrownError: unknown): string {
  const meaningful: string[] = [];
  for (const line of stderrLines) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && trimmed !== LOCALIZATION_NOISE) {
      meaningful.push(trimmed);
    }
  }
  if (meaningful.length > 0) {
    return meaningful.join('\n');
  }
  if (thrownError instanceof Error && thrownError.message.length > 0) {
    return thrownError.message;
  }
  return 'OpenSCAD compilation failed with no geometry output.';
}

async function compileScad(request: RenderWorkerRequest): Promise<RenderWorkerResponse> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  try {
    const instance = await OpenSCAD({
      noInitialRun: true,
      print: (text: string) => {
        stdoutLines.push(text);
      },
      printErr: (text: string) => {
        stderrLines.push(text);
      },
    });

    for (const image of request.images) {
      const safeName = sanitizeFilename(image.filename);
      instance.FS.writeFile('/' + safeName, new Uint8Array(image.bytes));
    }

    instance.FS.writeFile('/input.scad', request.scadCode);

    const exitCode = instance.callMain([
      '/input.scad',
      '--backend=manifold',
      '--export-format=binstl',
      '-o',
      '/output.stl',
    ]);

    const log = [...stdoutLines, ...stderrLines].join('\n').trim();

    if (exitCode !== 0) {
      return {
        requestId: request.requestId,
        ok: false,
        error: formatErrorText(stderrLines, null),
        log,
      };
    }

    const rawBytes = instance.FS.readFile('/output.stl', { encoding: 'binary' });
    if (rawBytes.byteLength === 0) {
      return {
        requestId: request.requestId,
        ok: false,
        error: formatErrorText(stderrLines, null),
        log,
      };
    }

    // Copy out of Emscripten's WASM heap before transferring ownership back to the main thread.
    const stl = rawBytes.slice().buffer;
    return {
      requestId: request.requestId,
      ok: true,
      stl,
      log,
    };
  } catch (err) {
    const log = [...stdoutLines, ...stderrLines].join('\n').trim();
    return {
      requestId: request.requestId,
      ok: false,
      error: formatErrorText(stderrLines, err),
      log,
    };
  }
}

const workerScope = self as unknown as WorkerScope;

workerScope.onmessage = (event: MessageEvent<RenderWorkerRequest>) => {
  const request = event.data;
  void compileScad(request).then((response) => {
    if (response.ok) {
      workerScope.postMessage(response, [response.stl]);
    } else {
      workerScope.postMessage(response, []);
    }
  });
};
