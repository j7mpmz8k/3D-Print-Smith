import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import OpenSCAD from '@lofcz/openscad-wasm';
import type { FS, OpenSCAD as OpenSCADInstance } from '@lofcz/openscad-wasm';
import { addFonts } from '@lofcz/openscad-wasm/fonts';
import { addMCAD } from '@lofcz/openscad-wasm/mcad';
import { strToU8, zipSync } from 'three/examples/jsm/libs/fflate.module.js';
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
  type CustomizerParam,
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
import { validateCadBuffer } from '../services/cadValidation';

const STL_HEADER_BYTES = 84;
const STL_TRIANGLE_BYTES = 50;
const OPENSCAD_WASM_PATH = fileURLToPath(
  new URL('../../node_modules/@lofcz/openscad-wasm/openscad.wasm', import.meta.url),
);
const BOSL2_ZIP_PATH = fileURLToPath(
  new URL('../../client/public/libraries/bosl2.zip', import.meta.url),
);

let cachedWasmBuffer: ArrayBuffer | null = null;
let cachedBosl2Files: Map<string, Uint8Array> | null = null;
let cachedMcadFiles: Map<string, Uint8Array> | null = null;

interface CompiledStlMetrics {
  triangleCount: number;
  signedVolumeMm3: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  isWatertight: boolean;
  openEdgeCount: number;
}

function getWasmBuffer(): ArrayBuffer {
  if (cachedWasmBuffer === null) {
    const raw = readFileSync(OPENSCAD_WASM_PATH);
    cachedWasmBuffer = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  }
  return cachedWasmBuffer;
}

function getBosl2Files(): Map<string, Uint8Array> {
  if (cachedBosl2Files === null) {
    const zipBytes = new Uint8Array(readFileSync(BOSL2_ZIP_PATH));
    cachedBosl2Files = unpackBosl2Archive(zipBytes);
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

function assertNear(actual: number, expected: number, tolerance: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${actual} to be within ${tolerance} of ${expected}`,
  );
}

function computeSignedStlVolumeMm3(stlBuffer: ArrayBuffer): number {
  const view = new DataView(stlBuffer);
  const triCount = view.getUint32(80, true);
  let volume6 = 0;
  let triIndex = 0;

  while (triIndex < triCount) {
    const base = STL_HEADER_BYTES + triIndex * STL_TRIANGLE_BYTES;
    const x0 = view.getFloat32(base + 12, true);
    const y0 = view.getFloat32(base + 16, true);
    const z0 = view.getFloat32(base + 20, true);
    const x1 = view.getFloat32(base + 24, true);
    const y1 = view.getFloat32(base + 28, true);
    const z1 = view.getFloat32(base + 32, true);
    const x2 = view.getFloat32(base + 36, true);
    const y2 = view.getFloat32(base + 40, true);
    const z2 = view.getFloat32(base + 44, true);

    const cx = y1 * z2 - z1 * y2;
    const cy = z1 * x2 - x1 * z2;
    const cz = x1 * y2 - y1 * x2;
    volume6 += x0 * cx + y0 * cy + z0 * cz;
    triIndex += 1;
  }

  return volume6 / 6;
}

async function compileWithLibraries(
  scadCode: string,
  withFonts: boolean,
): Promise<CompiledStlMetrics> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const wasmBuffer = getWasmBuffer();

  const instance = await OpenSCAD({
    noInitialRun: true,
    print: (text: string) => {
      stdoutLines.push(text);
    },
    printErr: (text: string) => {
      stderrLines.push(text);
    },
    instantiateWasm: (imports: unknown, receiveInstance: (wasmInstance: unknown) => void) => {
      return WebAssembly.instantiate(wasmBuffer, imports as WebAssembly.Imports).then((result) => {
        receiveInstance(result.instance);
        return result.instance.exports;
      });
    },
  });

  if (withFonts) {
    addFonts(instance);
  }

  const required = detectRequiredScadLibraries(scadCode);
  if (required.needsMcad) {
    mountScadLibraryFiles(instance.FS, 'MCAD', getMcadFiles());
  }
  if (required.needsBosl2) {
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
  assert.equal(
    exitCode,
    0,
    `OpenSCAD exited with ${exitCode}: ${stderrLines.join('\n') || stdoutLines.join('\n')}`,
  );

  const stlBytes = instance.FS.readFile('/output.stl', { encoding: 'binary' }).slice();
  const stlBuffer = new Uint8Array(stlBytes).buffer;
  const validated = validateCadBuffer(Buffer.from(stlBuffer), 'stl');
  const parsed = parseAndCenterStl(stlBuffer);
  const printability = analyzePrintability(parsed.geometry);
  parsed.geometry.dispose();

  return {
    triangleCount: validated.triangleCount,
    signedVolumeMm3: computeSignedStlVolumeMm3(stlBuffer),
    minX: validated.bboxMinX,
    maxX: validated.bboxMaxX,
    minY: validated.bboxMinY,
    maxY: validated.bboxMaxY,
    minZ: validated.bboxMinZ,
    maxZ: validated.bboxMaxZ,
    sizeX: validated.sizeX,
    sizeY: validated.sizeY,
    sizeZ: validated.sizeZ,
    isWatertight: printability.isWatertight,
    openEdgeCount: printability.openEdgeCount,
  };
}

function findParam(params: CustomizerParam[], name: string): CustomizerParam {
  for (const param of params) {
    if (param.name === name) {
      return param;
    }
  }
  throw new Error(`Expected Customizer param "${name}" to exist.`);
}

describe('Milestone 11: Bundled Offline MCAD & BOSL2 OpenSCAD Libraries', () => {
  describe('1. detectRequiredScadLibraries', () => {
    it('returns false for plain OpenSCAD code and detects MCAD, BOSL2, or both accurately', () => {
      assert.deepEqual(detectRequiredScadLibraries('cube([20, 20, 10]);'), {
        needsMcad: false,
        needsBosl2: false,
      });

      assert.deepEqual(
        detectRequiredScadLibraries('use <MCAD/gears.scad>;\ngear();'),
        { needsMcad: true, needsBosl2: false },
      );

      assert.deepEqual(
        detectRequiredScadLibraries('include <BOSL2/std.scad>\ncuboid(10);'),
        { needsMcad: false, needsBosl2: true },
      );

      assert.deepEqual(
        detectRequiredScadLibraries(
          'include <BOSL2/std.scad>\nuse <MCAD/boxes.scad>\ncuboid(10);',
        ),
        { needsMcad: true, needsBosl2: true },
      );
    });

    it('handles optional whitespace inside angle brackets and enforces case sensitivity and keyword boundaries', () => {
      assert.deepEqual(
        detectRequiredScadLibraries('include <  BOSL2/threading.scad  >'),
        { needsMcad: false, needsBosl2: true },
      );
      assert.deepEqual(
        detectRequiredScadLibraries('use< MCAD/gears.scad >;'),
        { needsMcad: true, needsBosl2: false },
      );
      assert.deepEqual(
        detectRequiredScadLibraries('include /* inline */ <BOSL2/std.scad>'),
        { needsMcad: false, needsBosl2: true },
      );

      assert.deepEqual(
        detectRequiredScadLibraries('include <bosl2/std.scad>\nuse <mcad/gears.scad>'),
        { needsMcad: false, needsBosl2: false },
      );
      assert.deepEqual(
        detectRequiredScadLibraries('my_include <BOSL2/std.scad>\nreuse <MCAD/gears.scad>'),
        { needsMcad: false, needsBosl2: false },
      );
    });

    it('ignores directives inside line comments, block comments, and string literals', () => {
      const commentedOut = [
        '// include <BOSL2/std.scad>',
        '// use <MCAD/gears.scad>',
        '/* include <BOSL2/gears.scad>',
        '   use <MCAD/boxes.scad> */',
        'label = "include <BOSL2/std.scad> and use <MCAD/gears.scad>";',
        'escaped = "quote \\" include <BOSL2/std.scad> \\" end";',
        'cube(10);',
      ].join('\n');

      assert.deepEqual(detectRequiredScadLibraries(commentedOut), {
        needsMcad: false,
        needsBosl2: false,
      });

      const afterEscapedBackslash = [
        'note = "trailing backslash \\\\";',
        'include <BOSL2/std.scad>',
        'cuboid(10);',
      ].join('\n');
      assert.deepEqual(detectRequiredScadLibraries(afterEscapedBackslash), {
        needsMcad: false,
        needsBosl2: true,
      });
    });
  });

  describe('2. unpackBosl2Archive & mountScadLibraryFiles', () => {
    it('unpacks all 56 BOSL2 .scad modules from client/public/libraries/bosl2.zip and mounts cleanly', () => {
      const zipBytes = new Uint8Array(readFileSync(BOSL2_ZIP_PATH));
      const files = unpackBosl2Archive(zipBytes);

      assert.equal(files.size, 56);
      assert.equal(files.has('LICENSE'), false, 'non-.scad LICENSE file must be skipped');
      assert.equal(files.has('std.scad'), true);
      assert.equal(files.has('threading.scad'), true);
      assert.equal(files.has('gears.scad'), true);
      assert.equal(files.has('screws.scad'), true);
      assert.equal(files.has('joiners.scad'), true);
      assert.equal(files.has('hinges.scad'), true);

      const createdDirs = new Set<string>(['/libraries']);
      const writtenFiles = new Map<string, Uint8Array>();
      const fakeFs: OpenScadFsLike = {
        mkdir(path: string): void {
          if (createdDirs.has(path)) {
            const err = new Error('EEXIST: File exists') as Error & { code?: string };
            err.code = 'EEXIST';
            throw err;
          }
          createdDirs.add(path);
        },
        stat(path: string): unknown {
          if (createdDirs.has(path)) {
            return {};
          }
          throw new Error('ENOENT');
        },
        writeFile(path: string, data: string | ArrayBufferView): void {
          if (data instanceof Uint8Array) {
            writtenFiles.set(path, data);
          }
        },
      };

      mountScadLibraryFiles(fakeFs, 'BOSL2', files);
      assert.equal(createdDirs.has('/libraries/BOSL2'), true);
      assert.equal(writtenFiles.size, 56);
      assert.equal(writtenFiles.has('/libraries/BOSL2/std.scad'), true);

      // Mounting nested subdirectories (like MCAD/bitmap/*) creates intermediate directories.
      const nestedFiles = new Map<string, Uint8Array>([
        ['gears.scad', strToU8('// gears')],
        ['bitmap/bitmap.scad', strToU8('// bitmap')],
      ]);
      mountScadLibraryFiles(fakeFs, 'MCAD', nestedFiles);
      assert.equal(createdDirs.has('/libraries/MCAD/bitmap'), true);
      assert.equal(writtenFiles.has('/libraries/MCAD/bitmap/bitmap.scad'), true);
    });

    it('rejects path-traversal archive entries, control characters, missing std.scad, and unsafe mount paths', () => {
      const traversalZip = zipSync({
        'std.scad': strToU8('// std'),
        '../evil.scad': strToU8('// escape'),
      });
      assert.throws(() => unpackBosl2Archive(traversalZip), /unsafe entry path/i);

      const nestedZip = zipSync({
        'std.scad': strToU8('// std'),
        'sub/nested.scad': strToU8('// nested'),
      });
      assert.throws(() => unpackBosl2Archive(nestedZip), /unsafe entry path/i);

      const backslashZip = zipSync({
        'std.scad': strToU8('// std'),
        'sub\\evil.scad': strToU8('// backslash'),
      });
      assert.throws(() => unpackBosl2Archive(backslashZip), /unsafe entry path/i);

      const controlCharZip = zipSync({
        'std.scad': strToU8('// std'),
        'bad\u0000name.scad': strToU8('// nul'),
      });
      assert.throws(() => unpackBosl2Archive(controlCharZip), /unsafe entry path/i);

      const missingStdZip = zipSync({
        'gears.scad': strToU8('// gears'),
      });
      assert.throws(() => unpackBosl2Archive(missingStdZip), /std\.scad/i);

      const emptyStdZip = zipSync({
        'std.scad': new Uint8Array(0),
      });
      assert.throws(() => unpackBosl2Archive(emptyStdZip), /std\.scad/i);

      assert.throws(() => unpackBosl2Archive(new Uint8Array(0)), /empty/i);

      const noopFs: OpenScadFsLike = {
        mkdir(): void {},
        stat(): unknown {
          return {};
        },
        writeFile(): void {},
      };
      assert.throws(
        () => mountScadLibraryFiles(noopFs, '../BOSL2', new Map([['std.scad', strToU8('x')]])),
        /invalid openscad library directory/i,
      );
      assert.throws(
        () => mountScadLibraryFiles(noopFs, 'BOSL2', new Map([['../evil.scad', strToU8('x')]])),
        /invalid library file path/i,
      );
    });
  });

  describe('3. Real OpenSCAD WASM compilation with MCAD & BOSL2', () => {
    it('compiles an MCAD gear to a non-empty watertight positive-volume binary STL', async () => {
      const mcadGear =
        'use <MCAD/gears.scad>; linear_extrude(height=6) gear(number_of_teeth=16, circular_pitch=260);';
      const metrics = await compileWithLibraries(mcadGear, false);

      assert.ok(metrics.triangleCount > 100, `expected >100 triangles, got ${metrics.triangleCount}`);
      assert.ok(
        metrics.signedVolumeMm3 > 0,
        `expected positive volume, got ${metrics.signedVolumeMm3}`,
      );
      assertNear(metrics.sizeZ, 6, 0.05, 'MCAD gear height');
      assert.equal(metrics.isWatertight, true, 'MCAD gear STL must be watertight');
      assert.equal(metrics.openEdgeCount, 0, 'MCAD gear STL must have 0 open edges');
    });

    it('compiles a BOSL2 rounded cuboid with exact 30x20x12 mm bounds, Z_min = 0, watertight positive volume', async () => {
      const bosl2Cuboid = [
        'include <BOSL2/std.scad>',
        'cuboid([30, 20, 12], rounding=2, edges="Z", anchor=BOTTOM);',
      ].join('\n');
      const metrics = await compileWithLibraries(bosl2Cuboid, false);

      assert.ok(metrics.triangleCount > 24);
      assert.ok(metrics.signedVolumeMm3 > 6000 && metrics.signedVolumeMm3 < 7200);
      assertNear(metrics.sizeX, 30, 0.05, 'BOSL2 cuboid sizeX');
      assertNear(metrics.sizeY, 20, 0.05, 'BOSL2 cuboid sizeY');
      assertNear(metrics.sizeZ, 12, 0.05, 'BOSL2 cuboid sizeZ');
      assertNear(metrics.minZ, 0, 1e-3, 'BOSL2 cuboid minZ');
      assert.equal(metrics.isWatertight, true, 'BOSL2 cuboid must be watertight');
      assert.equal(metrics.openEdgeCount, 0);
    });

    it('compiles a BOSL2 metric threaded_rod to a watertight Z_min = 0 positive-volume STL', async () => {
      const bosl2Thread = [
        'include <BOSL2/std.scad>',
        'include <BOSL2/threading.scad>',
        '$fn = 24;',
        'threaded_rod(d=10, l=12, pitch=1.5, anchor=BOTTOM);',
      ].join('\n');
      const metrics = await compileWithLibraries(bosl2Thread, false);

      assert.ok(metrics.triangleCount > 200);
      assert.ok(metrics.signedVolumeMm3 > 400);
      assertNear(metrics.minZ, 0, 1e-3, 'BOSL2 threaded_rod minZ');
      assertNear(metrics.sizeZ, 12, 0.1, 'BOSL2 threaded_rod length');
      assert.equal(metrics.isWatertight, true, 'BOSL2 threaded_rod must be watertight');
      assert.equal(metrics.openEdgeCount, 0);
    });

    it('compiles a BOSL2 spur_gear to a watertight Z_min = 0 positive-volume STL', async () => {
      const bosl2Gear = [
        'include <BOSL2/std.scad>',
        'include <BOSL2/gears.scad>',
        'spur_gear(mod=2, teeth=14, thickness=6, anchor=BOTTOM);',
      ].join('\n');
      const metrics = await compileWithLibraries(bosl2Gear, false);

      assert.ok(metrics.triangleCount > 100);
      assert.ok(metrics.signedVolumeMm3 > 1000);
      assertNear(metrics.minZ, 0, 1e-3, 'BOSL2 spur_gear minZ');
      assertNear(metrics.sizeZ, 6, 0.05, 'BOSL2 spur_gear thickness');
      assert.equal(metrics.isWatertight, true, 'BOSL2 spur_gear must be watertight');
      assert.equal(metrics.openEdgeCount, 0);
    });
  });

  describe('4. 3D Edit directive hoisting & Customizer integration with BOSL2/MCAD', () => {
    it('hoists include/use directives above every 3D transform wrapper while preserving Customizer parameters', () => {
      const bosl2Source = [
        'include <BOSL2/std.scad> // BOSL2 core',
        'box_width = 30; // [10:1:80]',
        'box_height = 12;',
        'cuboid([box_width, 20, box_height], rounding=2, edges="Z", anchor=BOTTOM);',
      ].join('\n');

      const transformedVariants = [
        applyScadRotate(bosl2Source, 'x', 90),
        applyScadMirror(bosl2Source, 'x'),
        applyScadScale(bosl2Source, 1.5, 1, 1),
        applyScadDropToBed(bosl2Source, 4),
        applyScadLayFlat(bosl2Source, { x: 1, y: 0, z: 0 }),
        applyScadResizeToMm(
          bosl2Source,
          { x: 30, y: 20, z: 12 },
          { x: 60, y: null, z: null },
          true,
        ),
        applyScadDrillHole(bosl2Source, { x: 0, y: 0, z: 12 }, 6, { minZ: 0, maxZ: 12 }),
        applyScadTextStamp(bosl2Source, 'HI', 'emboss', 6, 1.2, { x: 0, y: 0 }, 12),
        applyScadPlaneCut(bosl2Source, 'below', 6, { minZ: 0, maxZ: 12, maxExtent: 30 }),
      ];

      for (const transformed of transformedVariants) {
        const lines = transformed.split('\n');
        assert.equal(
          lines[0],
          'include <BOSL2/std.scad> // BOSL2 core',
          `include directive must be hoisted to line 0:\n${transformed}`,
        );
        const moduleIndex = transformed.indexOf('module __ps_edit_1()');
        assert.ok(moduleIndex > 0, 'transform must wrap body in __ps_edit_1');
        assert.equal(
          transformed.indexOf('include <BOSL2/std.scad>', moduleIndex),
          -1,
          'include directive must never appear inside __ps_edit_1',
        );

        const params = extractCustomizerParams(transformed);
        assert.deepEqual(
          params.map((p) => p.name),
          ['box_width', 'box_height'],
        );
      }

      // Also verify one-liner `use <MCAD/...>; <geometry>` splits cleanly.
      const mcadOneLiner =
        'use <MCAD/gears.scad>; linear_extrude(height=6) gear(number_of_teeth=16, circular_pitch=260);';
      const rotatedMcad = applyScadRotate(mcadOneLiner, 'z', 45);
      assert.ok(rotatedMcad.startsWith('use <MCAD/gears.scad>;\n'));
      const mcadModuleIdx = rotatedMcad.indexOf('module __ps_edit_1()');
      assert.equal(rotatedMcad.indexOf('use <MCAD/gears.scad>', mcadModuleIdx), -1);
    });

    it('compiles hoisted BOSL2 3D edits (rotate, drop-to-bed, drill hole, text stamp, plane cut) and MCAD one-liner in real WASM', async () => {
      const baseSource = [
        'include <BOSL2/std.scad>',
        '$fn = 20;',
        'cuboid([30, 20, 12], rounding=2, edges="Z", anchor=BOTTOM);',
      ].join('\n');

      const baseMetrics = await compileWithLibraries(baseSource, false);

      // 1. Rotate 90 deg around X -> sizeY becomes 12, sizeZ becomes 20, minZ becomes -10; then Drop to Bed -> minZ becomes 0.
      const rotatedCode = applyScadRotate(baseSource, 'x', 90);
      const rotatedMetrics = await compileWithLibraries(rotatedCode, false);
      assert.equal(rotatedMetrics.isWatertight, true);
      assertNear(rotatedMetrics.sizeY, 12, 0.1, 'rotated sizeY');
      assertNear(rotatedMetrics.sizeZ, 20, 0.1, 'rotated sizeZ');
      assertNear(rotatedMetrics.minZ, -10, 0.1, 'rotated minZ before drop');

      const droppedCode = applyScadDropToBed(rotatedCode, rotatedMetrics.minZ);
      const droppedMetrics = await compileWithLibraries(droppedCode, false);
      assert.equal(droppedMetrics.isWatertight, true);
      assertNear(droppedMetrics.minZ, 0, 0.05, 'dropped minZ');
      assertNear(droppedMetrics.sizeZ, 20, 0.1, 'dropped sizeZ');

      // 2. Drill a 6 mm through-hole -> volume drops by ~pi * 3^2 * 12 (~339 mm^3).
      const drilledCode = applyScadDrillHole(
        baseSource,
        { x: 0, y: 0, z: 12 },
        6,
        { minZ: baseMetrics.minZ, maxZ: baseMetrics.maxZ },
      );
      const drilledMetrics = await compileWithLibraries(drilledCode, false);
      assert.equal(drilledMetrics.isWatertight, true);
      assertNear(
        baseMetrics.signedVolumeMm3 - drilledMetrics.signedVolumeMm3,
        Math.PI * 9 * 12,
        15,
        'drilled through-hole removed volume',
      );

      // 3. Text stamp emboss with addFonts -> maxZ increases by 1.2 mm.
      const stampedCode = applyScadTextStamp(
        baseSource,
        'OK',
        'emboss',
        7,
        1.2,
        { x: 0, y: 0 },
        baseMetrics.maxZ,
      );
      const stampedMetrics = await compileWithLibraries(stampedCode, true);
      assert.equal(stampedMetrics.isWatertight, true);
      assertNear(stampedMetrics.maxZ, 13.2, 0.1, 'stamped emboss maxZ');
      assert.ok(stampedMetrics.signedVolumeMm3 > baseMetrics.signedVolumeMm3);

      // 4. Plane cut keeping below 6 mm -> sizeZ drops to 6 mm.
      const cutCode = applyScadPlaneCut(baseSource, 'below', 6, {
        minZ: baseMetrics.minZ,
        maxZ: baseMetrics.maxZ,
        maxExtent: Math.max(baseMetrics.sizeX, baseMetrics.sizeY, baseMetrics.sizeZ),
      });
      const cutMetrics = await compileWithLibraries(cutCode, false);
      assert.equal(cutMetrics.isWatertight, true);
      assertNear(cutMetrics.sizeZ, 6, 0.05, 'plane-cut sizeZ');
      assertNear(cutMetrics.minZ, 0, 0.05, 'plane-cut minZ');

      // 5. One-liner MCAD gear rotated 30 deg around Z compiles cleanly!
      const mcadOneLiner =
        'use <MCAD/gears.scad>; linear_extrude(height=6) gear(number_of_teeth=16, circular_pitch=260);';
      const rotatedMcadMetrics = await compileWithLibraries(
        applyScadRotate(mcadOneLiner, 'z', 30),
        false,
      );
      assert.equal(rotatedMcadMetrics.isWatertight, true);
      assert.ok(rotatedMcadMetrics.signedVolumeMm3 > 0);
      assertNear(rotatedMcadMetrics.sizeZ, 6, 0.05, 'rotated MCAD gear height');
    });

    it('extracts and updates Customizer parameters alongside include <BOSL2/std.scad> and compiles updated geometry', async () => {
      const parameterizedBosl2 = [
        'include <BOSL2/std.scad>',
        '$fn = 20;',
        'box_width = 30; // [10:2:80]',
        'box_height = 10; // [4:1:40]',
        'round_edges = true; // [Enable Rounding]',
        'edge_mode = "Z"; // [Z, all]',
        'cuboid([box_width, 20, box_height], rounding = round_edges ? 2 : 0, edges = edge_mode, anchor = BOTTOM);',
      ].join('\n');

      const params = extractCustomizerParams(parameterizedBosl2);
      assert.deepEqual(
        params.map((p) => p.name),
        ['box_width', 'box_height', 'round_edges', 'edge_mode'],
      );
      assert.equal(findParam(params, 'box_width').value, 30);
      assert.equal(findParam(params, 'round_edges').value, true);
      assert.equal(findParam(params, 'edge_mode').value, 'Z');

      let updated = updateCustomizerParam(parameterizedBosl2, 'box_width', 44);
      updated = updateCustomizerParam(updated, 'box_height', 16);
      updated = updateCustomizerParam(updated, 'round_edges', false);

      assert.ok(updated.startsWith('include <BOSL2/std.scad>\n'));
      const metrics = await compileWithLibraries(updated, false);
      assert.equal(metrics.isWatertight, true);
      assertNear(metrics.sizeX, 44, 0.05, 'updated BOSL2 box_width');
      assertNear(metrics.sizeY, 20, 0.05, 'updated BOSL2 depth');
      assertNear(metrics.sizeZ, 16, 0.05, 'updated BOSL2 box_height');
      assertNear(metrics.minZ, 0, 1e-3, 'updated BOSL2 minZ');
    });
  });
});
