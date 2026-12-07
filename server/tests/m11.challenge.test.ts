import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import OpenSCAD from '@lofcz/openscad-wasm';
import type { FS, OpenSCAD as OpenSCADInstance } from '@lofcz/openscad-wasm';
import { addFonts } from '@lofcz/openscad-wasm/fonts';
import { addMCAD } from '@lofcz/openscad-wasm/mcad';
import { strToU8, unzipSync, zipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { parseAndCenterStl } from '../../client/src/lib/laserUtils';
import { analyzePrintability } from '../../client/src/lib/printabilityCheck';
import {
  detectRequiredScadLibraries,
  mountScadLibraryFiles,
  unpackBosl2Archive,
  type OpenScadFsLike,
} from '../../client/src/lib/scadLibraries';
import {
  extractCustomizerParams,
  updateCustomizerParam,
} from '../../client/src/lib/scadParams';
import {
  applyScadDrillHole,
  applyScadDropToBed,
  applyScadLayFlat,
  applyScadMirror,
  applyScadPlaneCut,
  applyScadResizeToMm,
  applyScadRotate,
  applyScadScale,
  applyScadTextStamp,
} from '../../client/src/lib/scadTransforms';
import type {
  RenderWorkerRequest,
  RenderWorkerResponse,
} from '../../client/src/workers/openscadWorker';
import { AiService } from '../services/aiService';
import { validateCadBuffer } from '../services/cadValidation';

const STL_HEADER_BYTES = 84;
const OPENSCAD_WASM_PATH = fileURLToPath(
  new URL('../../node_modules/@lofcz/openscad-wasm/openscad.wasm', import.meta.url),
);
const BOSL2_ZIP_PATH = fileURLToPath(
  new URL('../../client/public/libraries/bosl2.zip', import.meta.url),
);
const WORKER_MODULE_URL = pathToFileURL(
  fileURLToPath(new URL('../../client/src/workers/openscadWorker.ts', import.meta.url)),
).href;

let cachedWasmBytes: Buffer | null = null;
let cachedWasmBuffer: ArrayBuffer | null = null;
let cachedBosl2ZipBytes: Uint8Array | null = null;
let cachedBosl2Files: Map<string, Uint8Array> | null = null;
let cachedMcadFiles: Map<string, Uint8Array> | null = null;

interface CompileMountOptions {
  mountMcad: boolean;
  mountBosl2: boolean;
  mountFonts: boolean;
}

interface CompileOutcome {
  exitCode: number;
  triangleCount: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  minZ: number;
  maxZ: number;
  isWatertight: boolean;
  openEdgeCount: number;
  stderr: string;
}

type WorkerBosl2FetchMode = 'ok' | 'http503' | 'corrupt';

interface WorkerHarness {
  send(requestId: number, scadCode: string): Promise<RenderWorkerResponse>;
  setBosl2Mode(mode: WorkerBosl2FetchMode): void;
  getBosl2FetchCount(): number;
  restore(): void;
}

function getWasmBytes(): Buffer {
  if (cachedWasmBytes === null) {
    cachedWasmBytes = readFileSync(OPENSCAD_WASM_PATH);
  }
  return cachedWasmBytes;
}

function getWasmBuffer(): ArrayBuffer {
  if (cachedWasmBuffer === null) {
    const raw = getWasmBytes();
    const buffer = new ArrayBuffer(raw.byteLength);
    new Uint8Array(buffer).set(raw);
    cachedWasmBuffer = buffer;
  }
  return cachedWasmBuffer;
}

function getBosl2ZipBytes(): Uint8Array {
  if (cachedBosl2ZipBytes === null) {
    cachedBosl2ZipBytes = new Uint8Array(readFileSync(BOSL2_ZIP_PATH));
  }
  return cachedBosl2ZipBytes;
}

function getBosl2Files(): Map<string, Uint8Array> {
  if (cachedBosl2Files === null) {
    cachedBosl2Files = unpackBosl2Archive(getBosl2ZipBytes());
  }
  return cachedBosl2Files;
}

function getMcadFiles(): Map<string, Uint8Array> {
  if (cachedMcadFiles !== null) {
    return cachedMcadFiles;
  }

  const prefix = '/libraries/MCAD/';
  const createdDirs = new Set<string>();
  const files = new Map<string, Uint8Array>();

  const recorderFs: FS = {
    mkdir(path: string): void {
      createdDirs.add(path);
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
      if (!path.startsWith(prefix)) {
        return;
      }
      const relativePath = path.slice(prefix.length);
      if (relativePath.length === 0) {
        return;
      }
      if (data instanceof Uint8Array) {
        files.set(relativePath, data);
      } else if (typeof data === 'string') {
        files.set(relativePath, new TextEncoder().encode(data));
      } else {
        files.set(relativePath, new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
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
  addMCAD(recorderInstance);
  cachedMcadFiles = files;
  return files;
}

async function compileScadInWasm(
  scadCode: string,
  options: CompileMountOptions,
): Promise<CompileOutcome> {
  const stderrLines: string[] = [];
  const wasmBuffer = getWasmBuffer();

  const instance = await OpenSCAD({
    noInitialRun: true,
    print: () => {},
    printErr: (line: string) => {
      stderrLines.push(line);
    },
    instantiateWasm: (imports: unknown, receiveInstance: (wasmInstance: unknown) => void) => {
      return WebAssembly.instantiate(wasmBuffer, imports as WebAssembly.Imports).then((result) => {
        receiveInstance(result.instance);
        return result.instance.exports;
      });
    },
  });

  if (options.mountFonts) {
    addFonts(instance);
  }
  if (options.mountMcad) {
    mountScadLibraryFiles(instance.FS, 'MCAD', getMcadFiles());
  }
  if (options.mountBosl2) {
    mountScadLibraryFiles(instance.FS, 'BOSL2', getBosl2Files());
  }

  instance.FS.writeFile('/input.scad', scadCode);
  const exitCode = instance.callMain([
    '/input.scad',
    '--backend=manifold',
    '--export-format=binstl',
    '-o',
    '/output.stl',
  ]);
  const stderr = stderrLines.join('\n');

  if (exitCode !== 0) {
    return {
      exitCode,
      triangleCount: 0,
      sizeX: 0,
      sizeY: 0,
      sizeZ: 0,
      minZ: 0,
      maxZ: 0,
      isWatertight: false,
      openEdgeCount: 0,
      stderr,
    };
  }

  const rawBytes = instance.FS.readFile('/output.stl', { encoding: 'binary' });
  if (rawBytes.byteLength <= STL_HEADER_BYTES) {
    return {
      exitCode,
      triangleCount: 0,
      sizeX: 0,
      sizeY: 0,
      sizeZ: 0,
      minZ: 0,
      maxZ: 0,
      isWatertight: false,
      openEdgeCount: 0,
      stderr,
    };
  }

  const stlCopy = new Uint8Array(rawBytes.byteLength);
  stlCopy.set(rawBytes);
  const validated = validateCadBuffer(Buffer.from(stlCopy.buffer), 'stl');
  const parsed = parseAndCenterStl(stlCopy.buffer);
  const printability = analyzePrintability(parsed.geometry);
  parsed.geometry.dispose();

  return {
    exitCode,
    triangleCount: validated.triangleCount,
    sizeX: validated.sizeX,
    sizeY: validated.sizeY,
    sizeZ: validated.sizeZ,
    minZ: validated.bboxMinZ,
    maxZ: validated.bboxMaxZ,
    isWatertight: printability.isWatertight,
    openEdgeCount: printability.openEdgeCount,
    stderr,
  };
}

function buildZipWithRenamedEntry(placeholder9: string, target9: string): Uint8Array {
  assert.equal(placeholder9.length, 9);
  assert.equal(target9.length, 9);

  const rawZip = zipSync({
    'std.scad': strToU8('// valid std'),
    [placeholder9]: strToU8('// injected prototype entry'),
  });
  const patched = Buffer.from(rawZip);
  const needle = Buffer.from(placeholder9, 'utf8');
  const replacement = Buffer.from(target9, 'utf8');

  let index = patched.indexOf(needle);
  while (index !== -1) {
    replacement.copy(patched, index);
    index = patched.indexOf(needle, index + 9);
  }
  return new Uint8Array(patched);
}

let sharedWorkerLoaded = false;
let sharedWorkerPendingResolve: ((res: RenderWorkerResponse) => void) | null = null;
let sharedWorkerBosl2Mode: WorkerBosl2FetchMode = 'ok';
let sharedWorkerBosl2FetchCount = 0;

const sharedWorkerScope = {
  location: { origin: 'http://127.0.0.1:5173' } as Location,
  onmessage: null as ((event: MessageEvent<RenderWorkerRequest>) => void) | null,
  postMessage(message: RenderWorkerResponse, _transfer: Transferable[]): void {
    if (sharedWorkerPendingResolve !== null) {
      const resolve = sharedWorkerPendingResolve;
      sharedWorkerPendingResolve = null;
      resolve(message);
    }
  },
};

async function acquireRealWorkerHarness(): Promise<WorkerHarness> {
  const globalRecord = globalThis as Record<string, unknown>;
  const previousSelf = globalRecord.self;
  const previousFetch = globalThis.fetch;

  globalRecord.self = sharedWorkerScope;
  globalThis.fetch = (async (input: RequestInfo | URL): Promise<Response> => {
    let url: string;
    if (typeof input === 'string') {
      url = input;
    } else if (input instanceof URL) {
      url = input.href;
    } else {
      url = input.url;
    }

    if (url.endsWith('openscad.wasm')) {
      return new Response(new Uint8Array(getWasmBytes()), {
        status: 200,
        headers: { 'Content-Type': 'application/wasm' },
      });
    }
    if (url.endsWith('/libraries/bosl2.zip')) {
      sharedWorkerBosl2FetchCount += 1;
      switch (sharedWorkerBosl2Mode) {
        case 'http503':
          return new Response('Service Unavailable', { status: 503 });
        case 'corrupt':
          return new Response(new Uint8Array([0x50, 0x4b, 0x00, 0xff]), { status: 200 });
        case 'ok':
          return new Response(new Uint8Array(getBosl2ZipBytes()), {
            status: 200,
            headers: { 'Content-Type': 'application/zip' },
          });
      }
    }
    throw new Error(`Unexpected worker fetch URL: ${url}`);
  }) as typeof fetch;

  if (!sharedWorkerLoaded) {
    await import(WORKER_MODULE_URL);
    sharedWorkerLoaded = true;
  }

  return {
    send(requestId: number, scadCode: string): Promise<RenderWorkerResponse> {
      return new Promise((resolve) => {
        sharedWorkerPendingResolve = resolve;
        if (sharedWorkerScope.onmessage === null) {
          throw new Error('Expected openscadWorker.ts to register self.onmessage');
        }
        const event = new MessageEvent<RenderWorkerRequest>('message', {
          data: {
            requestId,
            scadCode,
            assets: [],
          },
        });
        sharedWorkerScope.onmessage(event);
      });
    },
    setBosl2Mode(mode: WorkerBosl2FetchMode): void {
      sharedWorkerBosl2Mode = mode;
    },
    getBosl2FetchCount(): number {
      return sharedWorkerBosl2FetchCount;
    },
    restore(): void {
      globalThis.fetch = previousFetch;
      if (previousSelf === undefined) {
        delete globalRecord.self;
      } else {
        globalRecord.self = previousSelf;
      }
    },
  };
}

describe('Milestone 11 Adversarial Challenge Probes (MCAD & BOSL2 Standard Libraries)', () => {
  describe('1. scadLibraries.ts — Comment/String Masking & OpenSCAD Lexer Parity', () => {
    it('masks tricky comment/string combinations without false positives or false negatives on standard single-line directives', () => {
      const adversarialInactive = [
        '// line comment with unmatched quote " and include <BOSL2/std.scad>',
        '/* unclosed quote " inside block comment and use <MCAD/gears.scad> */',
        'msg1 = "include <BOSL2/std.scad>";',
        'msg2 = "escaped quote \\"include <BOSL2/std.scad>\\" inside string";',
        'msg3 = "// comment marker inside string"; // use <MCAD/boxes.scad>',
        'msg4 = "/* block start inside string"; /* real comment include <BOSL2/std.scad> */',
        'my_include <BOSL2/std.scad>;',
        '$use <MCAD/gears.scad>;',
        'include <bosl2/std.scad>',
        'use <mcad/gears.scad>',
        '/* unclosed trailing block comment include <BOSL2/std.scad>',
      ].join('\n');

      assert.deepEqual(detectRequiredScadLibraries(adversarialInactive), {
        needsMcad: false,
        needsBosl2: false,
      });

      // C/OpenSCAD block comments do NOT nest: `/* outer /* inner */` closes at the first `*/`.
      const afterNonNestedBlockComment = '/* outer /* inner */ include<BOSL2/std.scad>;\ncuboid(8);';
      assert.deepEqual(detectRequiredScadLibraries(afterNonNestedBlockComment), {
        needsMcad: false,
        needsBosl2: true,
      });

      // Trailing escaped backslash inside string closes the string cleanly at `"`.
      const afterEscapedBackslash = 'path = "C:\\\\temp\\\\"; use<MCAD/boxes.scad>\ncube(5);';
      assert.deepEqual(detectRequiredScadLibraries(afterEscapedBackslash), {
        needsMcad: true,
        needsBosl2: false,
      });
    });

    it('BUG probe: detectRequiredScadLibraries detects valid OpenSCAD multi-line <...> directives and normalized ./ or /libraries/ library paths', async () => {
      const validBosl2Variants = [
        'include <\nBOSL2/std.scad\n>\ninclude\t<\nBOSL2/threading.scad\n>\n$fn = 16;\nthreaded_rod(d = 10, l = 8, pitch = 1.5);',
        'use\t<\nBOSL2/builtins.scad\n>\n_cube([12, 10, 8]);',
        'include <./BOSL2/std.scad>\ncuboid([12, 10, 8]);',
        'include </libraries/BOSL2/std.scad>\ncuboid([12, 10, 8]);',
      ];
      const validMcadVariants = [
        'use\t<\nMCAD/gears.scad\n>;\nlinear_extrude(height = 5) gear(number_of_teeth = 12, circular_pitch = 240);',
        'use <./MCAD/gears.scad>;\nlinear_extrude(height = 5) gear(number_of_teeth = 12, circular_pitch = 240);',
        'use </libraries/MCAD/gears.scad>;\nlinear_extrude(height = 5) gear(number_of_teeth = 12, circular_pitch = 240);',
      ];

      // Prove every variant is genuinely valid OpenSCAD in real WASM when mounted,
      // then assert detectRequiredScadLibraries detects the required library.
      for (const bosl2Code of validBosl2Variants) {
        const compiled = await compileScadInWasm(bosl2Code, {
          mountMcad: false,
          mountBosl2: true,
          mountFonts: false,
        });
        assert.equal(compiled.exitCode, 0, `OpenSCAD WASM accepted BOSL2 variant:\n${bosl2Code}`);
        assert.ok(compiled.triangleCount > 0);

        const detected = detectRequiredScadLibraries(bosl2Code);
        assert.equal(
          detected.needsBosl2,
          true,
          `detectRequiredScadLibraries missed valid OpenSCAD BOSL2 directive:\n${bosl2Code}`,
        );
      }

      for (const mcadCode of validMcadVariants) {
        const compiled = await compileScadInWasm(mcadCode, {
          mountMcad: true,
          mountBosl2: false,
          mountFonts: false,
        });
        assert.equal(compiled.exitCode, 0, `OpenSCAD WASM accepted MCAD variant:\n${mcadCode}`);
        assert.ok(compiled.triangleCount > 0);

        const detected = detectRequiredScadLibraries(mcadCode);
        assert.equal(
          detected.needsMcad,
          true,
          `detectRequiredScadLibraries missed valid OpenSCAD MCAD directive:\n${mcadCode}`,
        );
      }
    });
  });

  describe('2. Bundled bosl2.zip Integrity, License, UTF-8 & Archive Security', () => {
    it('verifies BSD-2-Clause LICENSE, strict UTF-8 across all 56 BOSL2 modules, internal reference closure, and WASM compilation of screws/joiners/hinges/rounding', async () => {
      const zipBytes = getBosl2ZipBytes();
      const rawEntries = unzipSync(zipBytes);
      const rawLicense = rawEntries.LICENSE;
      assert.ok(rawLicense instanceof Uint8Array && rawLicense.byteLength > 100);

      const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
      const licenseText = strictUtf8.decode(rawLicense);
      assert.match(licenseText, /BSD 2-Clause License/);
      assert.match(licenseText, /Redistribution and use in source and binary forms/);

      const unpacked = unpackBosl2Archive(zipBytes);
      assert.equal(unpacked.size, 56);

      const internalDirectivePattern = /(?:^|[^a-zA-Z0-9_$])(?:include|use)\s*<([^>\r\n]+)>/g;
      for (const [moduleName, bytes] of unpacked.entries()) {
        assert.ok(bytes.byteLength > 0, `BOSL2 module ${moduleName} must be non-empty`);
        const sourceText = strictUtf8.decode(bytes);
        assert.equal(sourceText.includes('\u0000'), false, `${moduleName} must not contain NUL`);

        for (const match of sourceText.matchAll(internalDirectivePattern)) {
          const rawTarget = match[1].trim();
          const normalized = rawTarget.startsWith('BOSL2/')
            ? rawTarget.slice('BOSL2/'.length)
            : rawTarget;
          assert.equal(
            unpacked.has(normalized),
            true,
            `BOSL2 module ${moduleName} references missing module "${rawTarget}"`,
          );
        }
      }

      const modulePrograms = [
        'include <BOSL2/std.scad>\ninclude <BOSL2/screws.scad>\n$fn = 16;\nscrew("M6", length = 12, anchor = BOTTOM);',
        'include <BOSL2/std.scad>\ninclude <BOSL2/joiners.scad>\ndovetail("male", slide = 10, width = 8, height = 5);',
        'include <BOSL2/std.scad>\ninclude <BOSL2/hinges.scad>\n$fn = 16;\nknuckle_hinge(length = 20, segs = 3, offset = 4, arm_height = 6);',
        'include <BOSL2/std.scad>\n$fn = 16;\nrounded_prism(rect([20, 14]), height = 10, joint_top = 2, joint_bot = 2, joint_sides = 2);',
      ];

      for (const program of modulePrograms) {
        const outcome = await compileScadInWasm(program, {
          mountMcad: false,
          mountBosl2: true,
          mountFonts: false,
        });
        assert.equal(outcome.exitCode, 0, `Failed to compile BOSL2 module program:\n${outcome.stderr}`);
        assert.ok(outcome.triangleCount > 10);
        assert.equal(outcome.isWatertight, true);
        assert.equal(outcome.openEdgeCount, 0);
      }
    });

    it('rejects Zip-Slip paths, NUL/control bytes, dotfile .scad entries, corrupt ZIP payloads, and unsafe virtual FS mount targets', () => {
      const badEntryNames = [
        '../evil.scad',
        '/etc/passwd.scad',
        'foo/bar.scad',
        'foo\\bar.scad',
        '..\\evil.scad',
        'evil\u0000.scad',
        'evil\u001f.scad',
        'evil\u007f.scad',
        '.scad',
        '.hidden.scad',
      ];

      for (const badName of badEntryNames) {
        const archive = zipSync({
          'std.scad': strToU8('// ok'),
          [badName]: strToU8('// bad'),
        });
        assert.throws(
          () => unpackBosl2Archive(archive),
          /unsafe entry path|invalid openscad module filename/i,
          `Expected unpackBosl2Archive to reject "${badName}"`,
        );
      }

      assert.throws(() => unpackBosl2Archive(new Uint8Array([1, 2, 3, 4, 5])));

      const noopFs: OpenScadFsLike = {
        mkdir(): void {},
        stat(): unknown {
          return {};
        },
        writeFile(): void {},
      };
      const oneFile = new Map<string, Uint8Array>([['std.scad', strToU8('// ok')]]);

      for (const badDir of ['', '.', '..', '../BOSL2', '/BOSL2', 'BOSL2/', 'A\\B', 'BOSL2\u0000']) {
        assert.throws(
          () => mountScadLibraryFiles(noopFs, badDir, oneFile),
          /invalid openscad library directory/i,
        );
      }

      for (const badRel of [
        '',
        '/std.scad',
        'sub/',
        '../std.scad',
        'sub/../std.scad',
        'sub\\std.scad',
        'sub/bad\u0000.scad',
      ]) {
        assert.throws(
          () => mountScadLibraryFiles(noopFs, 'BOSL2', new Map([[badRel, strToU8('// x')]])),
          /invalid library file path/i,
        );
      }
    });

    it('BUG probe: unpackBosl2Archive and mountScadLibraryFiles reject __proto__ prototype-chain entries against plain-object unzipSync and Emscripten MEMFS', () => {
      const noopFs: OpenScadFsLike = {
        mkdir(): void {},
        stat(): unknown {
          return {};
        },
        writeFile(): void {},
      };

      // 1. A ZIP entry named "__proto__" mutates the prototype of fflate.unzipSync's
      // returned plain object and is silently omitted by Object.entries(entries).
      const protoZip = buildZipWithRenamedEntry('123456789', '__proto__');
      assert.throws(
        () => unpackBosl2Archive(protoZip),
        /unsafe|invalid|proto/i,
        'unpackBosl2Archive must reject archives containing a "__proto__" entry',
      );

      // 2. Emscripten MEMFS stores directory children on a plain `{}` (`node.contents[name] = node`),
      // so mounting a segment named "__proto__" mutates `node.contents` prototype chain.
      assert.throws(
        () =>
          mountScadLibraryFiles(
            noopFs,
            '__proto__',
            new Map([['std.scad', strToU8('// ok')]]),
          ),
        /invalid|unsafe|proto/i,
        'mountScadLibraryFiles must reject "__proto__" as libraryDir',
      );
      assert.throws(
        () =>
          mountScadLibraryFiles(
            noopFs,
            'BOSL2',
            new Map([['__proto__/evil.scad', strToU8('// ok')]]),
          ),
        /invalid|unsafe|proto/i,
        'mountScadLibraryFiles must reject "__proto__" path segments',
      );
    });
  });

  describe('3. scadTransforms.ts — Directive & Customizer Hoisting with Real OpenSCAD WASM', () => {
    it('compiles all 9 3D Edit transforms when Customizer parameters precede or interleave clean single-line BOSL2 & MCAD directives', async () => {
      const interleavedSource = [
        '// Top comment before parameters and libraries',
        'rod_diam = 10; // [6:20]',
        'include <BOSL2/std.scad>',
        'rod_len = 12; // [6:30]',
        'include <BOSL2/threading.scad>',
        '',
        'module collar() {',
        '  cyl(d = rod_diam + 4, h = 2, anchor = BOTTOM);',
        '}',
        '',
        'use <MCAD/boxes.scad>;',
        '$fn = 18;',
        'union() {',
        '  collar();',
        '  threaded_rod(d = rod_diam, l = rod_len, pitch = 1.5, anchor = BOTTOM);',
        '}',
      ].join('\n');

      const edits = [
        applyScadRotate(interleavedSource, 'x', 90),
        applyScadScale(interleavedSource, 1.2, 1.2, 1),
        applyScadMirror(interleavedSource, 'y'),
        applyScadPlaneCut(interleavedSource, 'below', 6, { minZ: 0, maxZ: 12, maxExtent: 20 }),
        applyScadLayFlat(interleavedSource, { x: 0, y: 1, z: 0 }),
        applyScadDropToBed(interleavedSource, -3),
        applyScadResizeToMm(
          interleavedSource,
          { x: 14, y: 14, z: 12 },
          { x: 28, y: null, z: null },
          true,
        ),
        applyScadDrillHole(interleavedSource, { x: 0, y: 0, z: 12 }, 3, { minZ: 0, maxZ: 12 }),
        applyScadTextStamp(interleavedSource, 'M', 'emboss', 4, 0.8, { x: 0, y: 0 }, 12),
      ];

      for (const edited of edits) {
        const params = extractCustomizerParams(edited);
        assert.deepEqual(
          params.map((p) => p.name),
          ['rod_diam', 'rod_len'],
        );

        const updated = updateCustomizerParam(edited, 'rod_len', 14);
        const compiled = await compileScadInWasm(updated, {
          mountMcad: true,
          mountBosl2: true,
          mountFonts: true,
        });
        assert.equal(compiled.exitCode, 0, `Expected 3D edit to compile cleanly:\n${compiled.stderr}`);
        assert.ok(compiled.triangleCount > 50);
      }
    });

    it('BUG probe: scadTransforms hoists root-scope include/use directives preceded by block comments, statements, or split across lines so 3D edits compile in OpenSCAD WASM', async () => {
      const validRootDirectivePrograms: { label: string; code: string }[] = [
        {
          label: 'leading inline block comment before include',
          code: '/* Load BOSL2 core */ include <BOSL2/std.scad>\ncuboid([20, 15, 10], anchor = BOTTOM);',
        },
        {
          label: 'multi-line block comment closing before include on same line',
          code: '/* Project header\n   using BOSL2 */ include <BOSL2/std.scad>\ncuboid([20, 15, 10], anchor = BOTTOM);',
        },
        {
          label: 'special variable assignment before include on same line',
          code: '$fn = 20; include <BOSL2/std.scad>\ncuboid([20, 15, 10], rounding = 2, edges = "Z", anchor = BOTTOM);',
        },
        {
          label: 'Customizer parameter before include on same line',
          code: 'width = 24; include <BOSL2/std.scad>\ncuboid([width, 15, 10], anchor = BOTTOM);',
        },
        {
          label: 'helper module closing brace before use on same line',
          code: 'module hub() {\n  cylinder(h = 6, d = 6, $fn = 16);\n} use <MCAD/gears.scad>;\nunion() { hub(); linear_extrude(height = 4) gear(number_of_teeth = 12, circular_pitch = 240); }',
        },
        {
          label: 'two directives separated by inline block comment on same line',
          code: 'include <BOSL2/std.scad> /* plus gears */ use <MCAD/gears.scad>;\nunion() { cuboid([10, 10, 4], anchor = BOTTOM); linear_extrude(height = 4) gear(number_of_teeth = 12, circular_pitch = 240); }',
        },
        {
          label: 'newline between include keyword and angle-bracket path',
          code: 'include\n<BOSL2/std.scad>\ncuboid([20, 15, 10], anchor = BOTTOM);',
        },
      ];

      for (const item of validRootDirectivePrograms) {
        // 1. Confirm untouched program is 100% valid OpenSCAD in real WASM.
        const baseline = await compileScadInWasm(item.code, {
          mountMcad: true,
          mountBosl2: true,
          mountFonts: false,
        });
        assert.equal(
          baseline.exitCode,
          0,
          `Baseline OpenSCAD program (${item.label}) must compile cleanly:\n${baseline.stderr}`,
        );
        assert.ok(baseline.triangleCount > 0);

        // 2. Apply 3D Edit transform and compile in real WASM.
        const rotated = applyScadRotate(item.code, 'z', 45);
        const afterEdit = await compileScadInWasm(rotated, {
          mountMcad: true,
          mountBosl2: true,
          mountFonts: false,
        });
        assert.equal(
          afterEdit.exitCode,
          0,
          `3D Edit broke valid OpenSCAD program (${item.label}) with stderr:\n${afterEdit.stderr}\nTransformed code:\n${rotated}`,
        );
        assert.ok(afterEdit.triangleCount > 0);
      }
    });
  });

  describe('4. openscadWorker.ts & AiService — Lazy Loading, Cache Recovery & BOSL2 Fonts', () => {
    it('lazily fetches bosl2.zip only when needed, resets cache on HTTP/ZIP errors to recover on retry, and advertises BOSL2/MCAD in AiService system prompt', async () => {
      const worker = await acquireRealWorkerHarness();
      try {
        const initialCount = worker.getBosl2FetchCount();

        // 1. Plain OpenSCAD and MCAD-only renders must never fetch /libraries/bosl2.zip.
        const plainRes = await worker.send(1, 'cube([12, 10, 8]);');
        assert.equal(plainRes.ok, true);
        assert.equal(worker.getBosl2FetchCount(), initialCount);

        const mcadRes = await worker.send(
          2,
          'use <MCAD/gears.scad>;\nlinear_extrude(height = 4) gear(number_of_teeth = 12, circular_pitch = 240);',
        );
        assert.equal(mcadRes.ok, true);
        assert.equal(worker.getBosl2FetchCount(), initialCount);

        // 2. HTTP 503 on bosl2.zip returns ok=false and clears the rejected promise cache.
        worker.setBosl2Mode('http503');
        const failHttp = await worker.send(3, 'include <BOSL2/std.scad>\ncuboid(10);');
        assert.equal(failHttp.ok, false);
        if (!failHttp.ok) {
          assert.match(failHttp.error, /HTTP 503/);
        }
        assert.equal(worker.getBosl2FetchCount(), initialCount + 1);

        // 3. Corrupt ZIP payload returns ok=false and clears the rejected promise cache.
        worker.setBosl2Mode('corrupt');
        const failZip = await worker.send(4, 'include <BOSL2/std.scad>\ncuboid(10);');
        assert.equal(failZip.ok, false);
        assert.equal(worker.getBosl2FetchCount(), initialCount + 2);

        // 4. Subsequent render retries fetch, succeeds, and caches unpacked files for later renders.
        worker.setBosl2Mode('ok');
        const recovered = await worker.send(5, 'include <BOSL2/std.scad>\ncuboid([16, 12, 8]);');
        assert.equal(recovered.ok, true);
        assert.equal(worker.getBosl2FetchCount(), initialCount + 3);

        const cachedFollowUp = await worker.send(
          6,
          'include <BOSL2/std.scad>\ncyl(d = 10, h = 14, anchor = BOTTOM);',
        );
        assert.equal(cachedFollowUp.ok, true);
        assert.equal(worker.getBosl2FetchCount(), initialCount + 3);
      } finally {
        worker.restore();
      }

      // 5. Verify AiService public boundary includes offline BOSL2 & MCAD rules in system prompt.
      let capturedSystemPrompt = '';
      const fakeFetch: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const parsedBody = JSON.parse(String(init !== undefined ? init.body : '{}')) as {
          messages: { role: string; content: string }[];
        };
        for (const msg of parsedBody.messages) {
          if (msg.role === 'system') {
            capturedSystemPrompt = msg.content;
          }
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'stop',
                message: {
                  content: '```openscad\ninclude <BOSL2/std.scad>\ncuboid([20, 20, 10]);\n```',
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const aiService = new AiService(fakeFetch, 5000, null);
      const generated = await aiService.generateScad({
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-test-secret-9999',
        currentScadCode: 'cube(10);',
        prompt: 'Make a rounded box',
        recentPrompts: [],
        geometryImages: [],
        referenceImages: [],
        cadAssets: [],
        viewportSnapshot: null,
        laserHighlights: [],
        signal: null,
      });

      assert.match(generated.scadCode, /include <BOSL2\/std\.scad>/);
      assert.match(capturedSystemPrompt, /include <BOSL2\/std\.scad>/);
      assert.match(capturedSystemPrompt, /use <MCAD\/gears\.scad>/);
      assert.match(capturedSystemPrompt, /Never `include` or `use` any other external library/);
    });

    it('BUG probe: openscadWorker mounts bundled fonts for BOSL2 3D text modules (text3d, path_text) that invoke text() internally', async () => {
      const worker = await acquireRealWorkerHarness();
      try {
        worker.setBosl2Mode('ok');

        const text3dRes = await worker.send(
          50,
          'include <BOSL2/std.scad>\ntext3d("3DPrintSmith", h = 3, size = 8, anchor = BOTTOM);',
        );
        assert.equal(
          text3dRes.ok,
          true,
          `Expected openscadWorker to compile BOSL2 text3d() with fonts mounted, got error:\n${text3dRes.ok ? '' : text3dRes.error}`,
        );

        const pathTextRes = await worker.send(
          51,
          'include <BOSL2/std.scad>\npath_text([[0, 0, 0], [25, 0, 0]], "OK", size = 6, lettersize = 5, h = 2);',
        );
        assert.equal(
          pathTextRes.ok,
          true,
          `Expected openscadWorker to compile BOSL2 path_text() with fonts mounted, got error:\n${pathTextRes.ok ? '' : pathTextRes.error}`,
        );
      } finally {
        worker.restore();
      }
    });
  });
});
