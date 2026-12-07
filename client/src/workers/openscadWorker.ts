import OpenSCAD from '@lofcz/openscad-wasm';
import type { FS, OpenSCAD as OpenSCADInstance } from '@lofcz/openscad-wasm';

interface WorkerScope {
  onmessage: ((event: MessageEvent<RenderWorkerRequest>) => void) | null;
  postMessage: (message: RenderWorkerResponse, transfer: Transferable[]) => void;
}

interface CachedFontFile {
  path: string;
  bytes: Uint8Array;
}

interface CachedFontBundle {
  directories: string[];
  files: CachedFontFile[];
}

const LOCALIZATION_NOISE = "Could not initialize localization (application path is '/').";
const ALLOWED_ASSET_FILENAME_PATTERN =
  /^(?:img_[1-9]\d*\.png|cad_[1-9]\d*\.(?:stl|svg|dxf|off))$/;
const TEXT_CALL_PATTERN = /\btext\s*\(/;

let cachedFonts: CachedFontBundle | null = null;

async function getCachedFonts(): Promise<CachedFontBundle> {
  if (cachedFonts !== null) {
    return cachedFonts;
  }
  const fontsModule = await import('@lofcz/openscad-wasm/fonts');
  const directories: string[] = [];
  const createdDirs = new Set<string>();
  const files: CachedFontFile[] = [];

  const recorderFs: FS = {
    mkdir(path: string): void {
      if (!createdDirs.has(path)) {
        createdDirs.add(path);
        directories.push(path);
      }
    },
    rename(): void {},
    rmdir(): void {},
    stat(path: string): unknown {
      if (createdDirs.has(path)) {
        return {};
      }
      throw new Error('ENOENT');
    },
    readFile: ((_path: string) => new Uint8Array(0)) as FS['readFile'],
    writeFile(path: string, data: string | ArrayBufferView): void {
      if (data instanceof Uint8Array) {
        files.push({ path, bytes: data });
      } else if (typeof data === 'string') {
        files.push({ path, bytes: new TextEncoder().encode(data) });
      } else {
        files.push({
          path,
          bytes: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        });
      }
    },
    unlink(): void {},
  };

  const recorderInstance: OpenSCADInstance = {
    callMain(): number {
      return 0;
    },
    FS: recorderFs,
  };
  fontsModule.addFonts(recorderInstance);

  cachedFonts = { directories, files };
  return cachedFonts;
}

function mountCachedFonts(fs: FS, bundle: CachedFontBundle): void {
  for (const dir of bundle.directories) {
    let exists = true;
    try {
      fs.stat(dir);
    } catch {
      exists = false;
    }
    if (!exists) {
      fs.mkdir(dir);
    }
  }
  for (const file of bundle.files) {
    fs.writeFile(file.path, file.bytes);
  }
}

function safeUnlink(fs: FS, path: string): void {
  try {
    fs.unlink(path);
  } catch {
    // Ignore cleanup errors if the file was already removed or never written.
  }
}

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

    const mountedPaths: string[] = [];
    for (const asset of request.assets) {
      const safeName = sanitizeFilename(asset.filename);
      const mountPath = '/' + safeName;
      instance.FS.writeFile(mountPath, new Uint8Array(asset.bytes));
      mountedPaths.push(mountPath);
    }
    request.assets.length = 0;

    if (TEXT_CALL_PATTERN.test(request.scadCode)) {
      const fontBundle = await getCachedFonts();
      mountCachedFonts(instance.FS, fontBundle);
    }

    instance.FS.writeFile('/input.scad', request.scadCode);
    mountedPaths.push('/input.scad');

    const exitCode = instance.callMain([
      '/input.scad',
      '--backend=manifold',
      '--export-format=binstl',
      '-o',
      '/output.stl',
    ]);

    for (const mountedPath of mountedPaths) {
      safeUnlink(instance.FS, mountedPath);
    }

    const log = [...stdoutLines, ...stderrLines].join('\n').trim();

    if (exitCode !== 0) {
      safeUnlink(instance.FS, '/output.stl');
      return {
        requestId: request.requestId,
        ok: false,
        error: formatErrorText(stderrLines, null),
        log,
      };
    }

    const rawBytes = instance.FS.readFile('/output.stl', { encoding: 'binary' });
    if (isEmptyBinaryStl(rawBytes)) {
      safeUnlink(instance.FS, '/output.stl');
      return {
        requestId: request.requestId,
        ok: false,
        error: 'OpenSCAD produced an empty STL with no triangles to display.',
        log,
      };
    }

    // Copy out of Emscripten's WASM heap before transferring ownership back to the main thread.
    const stl = rawBytes.slice().buffer;
    safeUnlink(instance.FS, '/output.stl');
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
