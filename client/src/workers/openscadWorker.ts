import OpenSCAD from '@lofcz/openscad-wasm';

interface WorkerScope {
  onmessage: ((event: MessageEvent<RenderWorkerRequest>) => void) | null;
  postMessage: (message: RenderWorkerResponse, transfer: Transferable[]) => void;
}

const LOCALIZATION_NOISE = "Could not initialize localization (application path is '/').";
const ALLOWED_ASSET_FILENAME_PATTERN =
  /^(?:img_[1-9]\d*\.png|cad_[1-9]\d*\.(?:stl|svg|dxf|off))$/;
const TEXT_CALL_PATTERN = /\btext\s*\(/;

function sanitizeFilename(filename: string): string {
  if (!ALLOWED_ASSET_FILENAME_PATTERN.test(filename)) {
    throw new Error(`Invalid asset filename: ${filename}`);
  }
  return filename;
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

// Binary STL: 80-byte header plus a 4-byte little-endian triangle count. A
// payload with no triangles parses to a 0.0 × 0.0 × 0.0 mm mesh, so treat it
// as a failure instead of handing empty geometry to the preview.
function isEmptyBinaryStl(bytes: Uint8Array): boolean {
  if (bytes.byteLength <= 84) {
    return true;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(80, true) === 0;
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

    for (const asset of request.assets) {
      const safeName = sanitizeFilename(asset.filename);
      instance.FS.writeFile('/' + safeName, new Uint8Array(asset.bytes));
    }

    if (TEXT_CALL_PATTERN.test(request.scadCode)) {
      const fontsModule = await import('@lofcz/openscad-wasm/fonts');
      fontsModule.addFonts(instance);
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
    if (isEmptyBinaryStl(rawBytes)) {
      return {
        requestId: request.requestId,
        ok: false,
        error: 'OpenSCAD produced an empty STL with no triangles to display.',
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

export interface WorkerAsset {
  filename: string;
  bytes: ArrayBuffer;
}

export interface RenderWorkerRequest {
  requestId: number;
  scadCode: string;
  assets: WorkerAsset[];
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
