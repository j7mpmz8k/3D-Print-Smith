import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import OpenSCAD from '@lofcz/openscad-wasm';
import { addFonts } from '@lofcz/openscad-wasm/fonts';
import * as THREE from 'three';
import { strFromU8, unzipSync } from 'three/examples/jsm/libs/fflate.module.js';
import {
  generateCurvedLithophaneStl,
  type CurvedLithophaneOptions,
} from '../../client/src/lib/curvedLithophane';
import { parseAndCenterStl } from '../../client/src/lib/laserUtils';
import { computeLineDiff, type DiffLine } from '../../client/src/lib/lineDiff';
import {
  convertGeometryTo3mf,
  exportModelFile,
} from '../../client/src/lib/meshExporter';
import { analyzePrintability } from '../../client/src/lib/printabilityCheck';
import {
  extractCustomizerParams,
  extractScadParameters,
  updateCustomizerParam,
  updateScadParameter,
  type CustomizerParam,
} from '../../client/src/lib/scadParams';
import {
  applyScadDrillHole,
  applyScadDropToBed,
  applyScadLayFlat,
  applyScadResizeToMm,
  applyScadTextStamp,
} from '../../client/src/lib/scadTransforms';
import { computeStlPrintStats } from '../../client/src/lib/stlPrintStats';
import { validateCadBuffer } from '../services/cadValidation';

const STL_HEADER_BYTES = 84;
const STL_TRIANGLE_BYTES = 50;
const MAX_LITHO_TRIANGLES = 450000;
const OPENSCAD_WASM_PATH = fileURLToPath(
  new URL('../../node_modules/@lofcz/openscad-wasm/openscad.wasm', import.meta.url),
);

interface ScadVirtualAsset {
  filename: string;
  bytes: Uint8Array;
}

interface CapturedDownload {
  fileName: string;
  blob: Blob;
  url: string;
  revoked: boolean;
}

interface StlFaceSample {
  normal: { x: number; y: number; z: number };
  vertices: { x: number; y: number; z: number }[];
}

function assertNear(actual: number, expected: number, tolerance: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${actual} to be within ${tolerance} of ${expected}`,
  );
}

function buildGradientLuminanceGrid(width: number, height: number): Uint8Array {
  const grid = new Uint8Array(width * height);
  let row = 0;
  while (row < height) {
    let col = 0;
    while (col < width) {
      const denom = width + height - 2;
      const value = denom > 0 ? Math.round(((col + row) / denom) * 255) : 128;
      grid[row * width + col] = value;
      col += 1;
    }
    row += 1;
  }
  return grid;
}

function readBinaryStlTriangles(stlBuffer: ArrayBuffer): StlFaceSample[] {
  const view = new DataView(stlBuffer);
  const triCount = view.getUint32(80, true);
  const faces: StlFaceSample[] = [];
  let triIndex = 0;
  while (triIndex < triCount) {
    const base = STL_HEADER_BYTES + triIndex * STL_TRIANGLE_BYTES;
    const nx = view.getFloat32(base, true);
    const ny = view.getFloat32(base + 4, true);
    const nz = view.getFloat32(base + 8, true);
    const vertices: { x: number; y: number; z: number }[] = [];
    let vIdx = 0;
    while (vIdx < 3) {
      const vBase = base + 12 + vIdx * 12;
      vertices.push({
        x: view.getFloat32(vBase, true),
        y: view.getFloat32(vBase + 4, true),
        z: view.getFloat32(vBase + 8, true),
      });
      vIdx += 1;
    }
    faces.push({
      normal: { x: nx, y: ny, z: nz },
      vertices,
    });
    triIndex += 1;
  }
  return faces;
}

async function compileScadToBinaryStl(
  scadCode: string,
  assets: ScadVirtualAsset[],
  withFonts: boolean,
): Promise<ArrayBuffer> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  const instance = await OpenSCAD({
    noInitialRun: true,
    print: (text: string) => {
      stdoutLines.push(text);
    },
    printErr: (text: string) => {
      stderrLines.push(text);
    },
    instantiateWasm: (imports: unknown, receiveInstance: (wasmInstance: unknown) => void) => {
      return WebAssembly.instantiate(
        readFileSync(OPENSCAD_WASM_PATH),
        imports as WebAssembly.Imports,
      ).then((result) => {
        receiveInstance(result.instance);
        return result.instance.exports;
      });
    },
  });

  if (withFonts) {
    addFonts(instance);
  }

  for (const asset of assets) {
    instance.FS.writeFile(`/${asset.filename}`, asset.bytes);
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
  return new Uint8Array(stlBytes).buffer;
}

class ScopedFileReader {
  result: ArrayBuffer | string | null = null;
  onloadend: (() => void) | null = null;
  onerror: ((err: unknown) => void) | null = null;

  readAsArrayBuffer(blob: Blob): void {
    blob
      .arrayBuffer()
      .then((buffer) => {
        this.result = buffer;
        if (this.onloadend !== null) {
          this.onloadend();
        }
      })
      .catch((caught: unknown) => {
        if (this.onerror !== null) {
          this.onerror(caught);
        }
      });
  }

  readAsDataURL(blob: Blob): void {
    blob
      .arrayBuffer()
      .then((buffer) => {
        const mime = blob.type.length > 0 ? blob.type : 'application/octet-stream';
        this.result = `data:${mime};base64,${Buffer.from(buffer).toString('base64')}`;
        if (this.onloadend !== null) {
          this.onloadend();
        }
      })
      .catch((caught: unknown) => {
        if (this.onerror !== null) {
          this.onerror(caught);
        }
      });
  }
}

async function withBrowserExportShims<T>(
  fn: (downloads: CapturedDownload[], flushTimers: () => void) => Promise<T>,
): Promise<T> {
  const globals = globalThis as Record<string, unknown>;
  const hadFileReader = 'FileReader' in globals;
  const prevFileReader = globals.FileReader;
  const hadDocument = 'document' in globals;
  const prevDocument = globals.document;
  const hadWindow = 'window' in globals;
  const prevWindow = globals.window;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  const downloads: CapturedDownload[] = [];
  const blobByUrl = new Map<string, Blob>();
  const pendingTimers: (() => void)[] = [];
  let activeLink: {
    href: string;
    download: string;
    style: { display: string };
    click: () => void;
  } | null = null;
  let appendedCount = 0;
  let nextUrlSeq = 0;

  URL.createObjectURL = (obj: Blob | MediaSource): string => {
    nextUrlSeq += 1;
    const fakeUrl = `blob:printsmith-m10-test/${nextUrlSeq}`;
    if (obj instanceof Blob) {
      blobByUrl.set(fakeUrl, obj);
    }
    return fakeUrl;
  };

  URL.revokeObjectURL = (url: string): void => {
    for (const entry of downloads) {
      if (entry.url === url) {
        entry.revoked = true;
      }
    }
  };

  globals.FileReader = ScopedFileReader;
  globals.window = {
    setTimeout(callback: () => void): number {
      pendingTimers.push(callback);
      return pendingTimers.length;
    },
  };
  globals.document = {
    createElement(tag: string): unknown {
      if (tag !== 'a') {
        throw new Error(`Unexpected createElement(${tag})`);
      }
      const link = {
        href: '',
        download: '',
        style: { display: '' },
        click(): void {
          const blob = blobByUrl.get(link.href);
          if (blob === undefined) {
            throw new Error(`Missing blob for URL ${link.href}`);
          }
          downloads.push({
            fileName: link.download,
            blob,
            url: link.href,
            revoked: false,
          });
        },
      };
      activeLink = link;
      return link;
    },
    body: {
      appendChild(node: unknown): void {
        assert.equal(node, activeLink);
        appendedCount += 1;
      },
      removeChild(node: unknown): void {
        assert.equal(node, activeLink);
        appendedCount -= 1;
        assert.equal(appendedCount, 0);
      },
    },
  };

  function flushTimers(): void {
    while (pendingTimers.length > 0) {
      const next = pendingTimers.shift();
      if (next !== undefined) {
        next();
      }
    }
  }

  try {
    return await fn(downloads, flushTimers);
  } finally {
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    if (hadFileReader) {
      globals.FileReader = prevFileReader;
    } else {
      delete globals.FileReader;
    }
    if (hadDocument) {
      globals.document = prevDocument;
    } else {
      delete globals.document;
    }
    if (hadWindow) {
      globals.window = prevWindow;
    } else {
      delete globals.window;
    }
  }
}

function findParamByName(params: CustomizerParam[], name: string): CustomizerParam {
  for (const param of params) {
    if (param.name === name) {
      return param;
    }
  }
  throw new Error(`Expected Customizer param "${name}" to be extracted.`);
}

function reconstructLines(lines: DiffLine[], side: 'old' | 'new'): string[] {
  const output: string[] = [];
  let expectedLineNum = 1;
  for (const entry of lines) {
    if (side === 'old') {
      if (entry.kind === 'same' || entry.kind === 'remove') {
        assert.equal(entry.oldLineNumber, expectedLineNum);
        if (entry.kind === 'remove') {
          assert.equal(entry.newLineNumber, null);
        } else {
          assert.notEqual(entry.newLineNumber, null);
        }
        output.push(entry.text);
        expectedLineNum += 1;
      } else {
        assert.equal(entry.oldLineNumber, null);
      }
    } else {
      if (entry.kind === 'same' || entry.kind === 'add') {
        assert.equal(entry.newLineNumber, expectedLineNum);
        if (entry.kind === 'add') {
          assert.equal(entry.oldLineNumber, null);
        } else {
          assert.notEqual(entry.oldLineNumber, null);
        }
        output.push(entry.text);
        expectedLineNum += 1;
      } else {
        assert.equal(entry.newLineNumber, null);
      }
    }
  }
  return output;
}

describe('Milestone 10 public-boundary feature suite', () => {
  describe('1. Curved Arc & 360-degree Cylinder Lithophanes', () => {
    it('generates watertight arc (120 deg) and cylinder (360 deg) STLs passing validateCadBuffer, analyzePrintability, and OpenSCAD Manifold import', async () => {
      const gridWidth = 48;
      const gridHeight = 32;
      const grid = buildGradientLuminanceGrid(gridWidth, gridHeight);
      const expectedHeightMm = 100 * (gridHeight / gridWidth);

      const shapes: CurvedLithophaneOptions[] = [
        {
          shape: 'arc',
          widthMm: 100,
          minThicknessMm: 0.8,
          maxThicknessMm: 3.2,
          invert: true,
          borderMm: 2,
          arcDegrees: 120,
        },
        {
          shape: 'cylinder',
          widthMm: 100,
          minThicknessMm: 0.8,
          maxThicknessMm: 3.2,
          invert: true,
          borderMm: 2,
          arcDegrees: 360,
        },
      ];

      for (const options of shapes) {
        const stl = generateCurvedLithophaneStl(grid, gridWidth, gridHeight, options);
        const validated = validateCadBuffer(Buffer.from(stl), 'stl');
        assert.equal(validated.storedFormat, 'stl');
        assert.equal(validated.mimeType, 'model/stl');
        assert.ok(validated.triangleCount > 0);
        assert.ok(validated.triangleCount <= MAX_LITHO_TRIANGLES);
        assert.equal(stl.byteLength, STL_HEADER_BYTES + validated.triangleCount * STL_TRIANGLE_BYTES);
        assertNear(validated.bboxMinZ, 0, 1e-4, `${options.shape} bboxMinZ`);
        assertNear(validated.sizeZ, expectedHeightMm, 1e-3, `${options.shape} sizeZ`);
        assert.ok(validated.sizeX > 0, `${options.shape} sizeX must be positive`);
        assert.ok(validated.sizeY > 0, `${options.shape} sizeY must be positive`);

        const parsed = parseAndCenterStl(stl);
        assertNear(parsed.rawMinZ, 0, 1e-4, `${options.shape} rawMinZ`);
        const printability = analyzePrintability(parsed.geometry);
        assert.equal(printability.totalTriangleCount, validated.triangleCount);
        assert.equal(printability.isWatertight, true, `${options.shape} must be watertight`);
        assert.equal(printability.openEdgeCount, 0, `${options.shape} must have 0 open edges`);
        assert.equal(
          printability.floatingIslandCount,
          0,
          `${options.shape} must have 0 floating islands`,
        );
        parsed.geometry.dispose();

        const compiledStl = await compileScadToBinaryStl(
          'import("cad_1.stl");',
          [{ filename: 'cad_1.stl', bytes: new Uint8Array(stl) }],
          false,
        );
        const revalidated = validateCadBuffer(Buffer.from(compiledStl), 'stl');
        assert.ok(
          revalidated.triangleCount >= validated.triangleCount,
          `${options.shape} OpenSCAD import output must contain valid triangles`,
        );
        assertNear(revalidated.bboxMinZ, 0, 1e-3, `${options.shape} OpenSCAD output minZ`);
      }
    });

    it('rejects invalid grids/options and auto-downsamples huge grids below 450000 triangles', () => {
      const validSmall = buildGradientLuminanceGrid(4, 4);
      const baseOptions: CurvedLithophaneOptions = {
        shape: 'arc',
        widthMm: 80,
        minThicknessMm: 0.8,
        maxThicknessMm: 3.0,
        invert: true,
        borderMm: 2,
        arcDegrees: 120,
      };

      assert.throws(
        () => generateCurvedLithophaneStl(new Uint8Array(2), 1, 2, baseOptions),
        /gridWidth/i,
      );
      assert.throws(
        () => generateCurvedLithophaneStl(new Uint8Array(2), 2, 1, baseOptions),
        /gridHeight/i,
      );
      assert.throws(
        () => generateCurvedLithophaneStl(new Uint8Array(10), 4, 4, baseOptions),
        /length/i,
      );
      assert.throws(
        () => generateCurvedLithophaneStl(validSmall, 4, 4, { ...baseOptions, widthMm: 9 }),
        /widthMm/i,
      );
      assert.throws(
        () => generateCurvedLithophaneStl(validSmall, 4, 4, { ...baseOptions, widthMm: 221 }),
        /widthMm/i,
      );
      assert.throws(
        () =>
          generateCurvedLithophaneStl(validSmall, 4, 4, {
            ...baseOptions,
            minThicknessMm: 0.3,
          }),
        /thickness/i,
      );
      assert.throws(
        () =>
          generateCurvedLithophaneStl(validSmall, 4, 4, {
            ...baseOptions,
            maxThicknessMm: 12.5,
          }),
        /thickness/i,
      );
      assert.throws(
        () =>
          generateCurvedLithophaneStl(validSmall, 4, 4, {
            ...baseOptions,
            minThicknessMm: 3.0,
            maxThicknessMm: 3.0,
          }),
        /thickness/i,
      );
      assert.throws(
        () => generateCurvedLithophaneStl(validSmall, 4, 4, { ...baseOptions, arcDegrees: 59 }),
        /arcDegrees/i,
      );
      assert.throws(
        () => generateCurvedLithophaneStl(validSmall, 4, 4, { ...baseOptions, arcDegrees: 241 }),
        /arcDegrees/i,
      );
      assert.throws(
        () => generateCurvedLithophaneStl(validSmall, 4, 4, { ...baseOptions, borderMm: -0.5 }),
        /borderMm/i,
      );

      const hugeWidth = 420;
      const hugeHeight = 320;
      const hugeGrid = buildGradientLuminanceGrid(hugeWidth, hugeHeight);
      const hugeShapes: ('arc' | 'cylinder')[] = ['arc', 'cylinder'];
      for (const shape of hugeShapes) {
        const hugeStl = generateCurvedLithophaneStl(hugeGrid, hugeWidth, hugeHeight, {
          ...baseOptions,
          shape,
        });
        const validated = validateCadBuffer(Buffer.from(hugeStl), 'stl');
        assert.ok(
          validated.triangleCount > 100000 && validated.triangleCount <= MAX_LITHO_TRIANGLES,
          `${shape} huge grid triangleCount=${validated.triangleCount} must downsample <= ${MAX_LITHO_TRIANGLES}`,
        );
      }
    });
  });

  describe('2. .3MF Export (meshExporter.ts)', () => {
    it('exports a valid ZIP (.3mf) with millimeter 3dmodel.model, deduplicated box vertices, exact triangle count, and non-mutated geometry', () => {
      const box = new THREE.BoxGeometry(10, 20, 30);
      const nonIndexedBox = box.toNonIndexed();
      const posSnapshot = new Float32Array(
        (nonIndexedBox.getAttribute('position').array as Float32Array).slice(),
      );

      const threeMfBytes = convertGeometryTo3mf(nonIndexedBox);
      assert.equal(threeMfBytes[0], 0x50);
      assert.equal(threeMfBytes[1], 0x4b);
      assert.equal(threeMfBytes[2], 0x03);
      assert.equal(threeMfBytes[3], 0x04);

      const entries = unzipSync(threeMfBytes);
      assert.deepEqual(Object.keys(entries).sort(), [
        '3D/3dmodel.model',
        '[Content_Types].xml',
        '_rels/.rels',
      ]);

      const contentTypesXml = strFromU8(entries['[Content_Types].xml']);
      assert.ok(contentTypesXml.includes('Extension="rels"'));
      assert.ok(contentTypesXml.includes('Extension="model"'));
      assert.ok(
        contentTypesXml.includes('application/vnd.ms-package.3dmanufacturing-3dmodel+xml'),
      );

      const relsXml = strFromU8(entries['_rels/.rels']);
      assert.ok(relsXml.includes('Target="/3D/3dmodel.model"'));
      assert.ok(relsXml.includes('http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel'));

      const modelXml = strFromU8(entries['3D/3dmodel.model']);
      assert.ok(modelXml.includes('unit="millimeter"'));
      assert.ok(modelXml.includes('<object id="1" type="model" name="PrintSmithModel">'));
      assert.ok(modelXml.includes('<item objectid="1"/>'));

      const vertexMatches = modelXml.match(/<vertex\s+x="[^"]+"\s+y="[^"]+"\s+z="[^"]+"\/>/g);
      const triangleMatches = modelXml.match(
        /<triangle\s+v1="(\d+)"\s+v2="(\d+)"\s+v3="(\d+)"\/>/g,
      );
      assert.ok(vertexMatches !== null);
      assert.ok(triangleMatches !== null);
      assert.equal(vertexMatches.length, 8, 'box mesh vertices must be deduplicated from 36 to 8');
      assert.equal(triangleMatches.length, 12, 'box mesh must contain exactly 12 triangles');

      for (const triTag of triangleMatches) {
        const match = /v1="(\d+)"\s+v2="(\d+)"\s+v3="(\d+)"/.exec(triTag);
        assert.ok(match !== null);
        const i0 = Number(match[1]);
        const i1 = Number(match[2]);
        const i2 = Number(match[3]);
        assert.ok(i0 >= 0 && i0 < 8);
        assert.ok(i1 >= 0 && i1 < 8);
        assert.ok(i2 >= 0 && i2 < 8);
        assert.notEqual(i0, i1);
        assert.notEqual(i1, i2);
        assert.notEqual(i2, i0);
      }

      assert.deepEqual(nonIndexedBox.getAttribute('position').array as Float32Array, posSnapshot);
      box.dispose();
      nonIndexedBox.dispose();
    });

    it('rejects empty, 0-face indexed, NaN, and Infinity geometries and strips .3mf extension cleanly across export formats', async () => {
      const emptyGeom = new THREE.BufferGeometry();

      const zeroFaceIndexed = new THREE.BufferGeometry();
      zeroFaceIndexed.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([0, 0, 0, 10, 0, 0, 0, 10, 0]), 3),
      );
      zeroFaceIndexed.setIndex([]);

      const nanGeom = new THREE.BufferGeometry();
      nanGeom.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([NaN, 0, 0, 10, 0, 0, 0, 10, 0]), 3),
      );

      const infGeom = new THREE.BufferGeometry();
      infGeom.setAttribute(
        'position',
        new THREE.BufferAttribute(new Float32Array([0, Infinity, 0, 10, 0, 0, 0, 10, 0]), 3),
      );

      for (const badGeom of [emptyGeom, zeroFaceIndexed, nanGeom, infGeom]) {
        assert.throws(
          () => convertGeometryTo3mf(badGeom),
          /empty|invalid|finite|triangle/i,
        );
        badGeom.dispose();
      }

      const validBox = new THREE.BoxGeometry(10, 10, 10);
      const dummyStl = new ArrayBuffer(84);
      await withBrowserExportShims(async (downloads, flushTimers) => {
        await exportModelFile(dummyStl, validBox, 'widget.3mf', '3mf');
        await exportModelFile(dummyStl, validBox, 'widget.3mf', 'stl');
        await exportModelFile(dummyStl, validBox, 'widget.3MF', 'obj');
        await exportModelFile(dummyStl, validBox, 'widget.3mf', 'glb');
        await exportModelFile(dummyStl, validBox, 'part.stl', '3mf');
        await exportModelFile(dummyStl, validBox, '.3mf', '3mf');

        assert.deepEqual(
          downloads.map((d) => d.fileName),
          [
            'widget.3mf',
            'widget.stl',
            'widget.obj',
            'widget.glb',
            'part.3mf',
            'model.3mf',
          ],
        );
        assert.equal(downloads[0].blob.type, 'model/3mf');
        const downloadedBytes = new Uint8Array(await downloads[0].blob.arrayBuffer());
        assert.equal(downloadedBytes[0], 0x50);
        assert.equal(downloadedBytes[1], 0x4b);
        flushTimers();
        assert.ok(downloads.every((d) => d.revoked));
      });
      validBox.dispose();
    });
  });

  describe('3. Watertight / Open-Edge Topology Check (printabilityCheck.ts)', () => {
    it('distinguishes closed box, box missing 1 face (openEdgeCount === 4), and non-manifold shared edge', () => {
      const closedBox = new THREE.BoxGeometry(10, 10, 10);
      closedBox.translate(0, 0, 5);
      const closedCheck = analyzePrintability(closedBox);
      assert.equal(closedCheck.totalTriangleCount, 12);
      assert.equal(closedCheck.isWatertight, true);
      assert.equal(closedCheck.openEdgeCount, 0);

      // Remove 1 face (last 2 triangles = 6 vertices = 18 floats) from non-indexed box.
      const nonIndexed = closedBox.toNonIndexed();
      const fullPositions = nonIndexed.getAttribute('position').array as Float32Array;
      const openPositions = fullPositions.slice(0, fullPositions.length - 18);
      const openBox = new THREE.BufferGeometry();
      openBox.setAttribute('position', new THREE.BufferAttribute(openPositions, 3));

      const openCheck = analyzePrintability(openBox);
      assert.equal(openCheck.totalTriangleCount, 10);
      assert.equal(openCheck.isWatertight, false);
      assert.equal(openCheck.openEdgeCount, 4);

      // Add a 3rd triangle sharing one of the closed box edges -> non-manifold edge + unclosed fin edges.
      const finPositions = new Float32Array(fullPositions.length + 9);
      finPositions.set(fullPositions, 0);
      finPositions.set(
        [
          -5, -5, 0,
          5, -5, 0,
          0, -12, 5,
        ],
        fullPositions.length,
      );
      const nonManifoldThreeTri = new THREE.BufferGeometry();
      nonManifoldThreeTri.setAttribute('position', new THREE.BufferAttribute(finPositions, 3));
      const threeTriCheck = analyzePrintability(nonManifoldThreeTri);
      assert.equal(threeTriCheck.totalTriangleCount, 13);
      assert.equal(threeTriCheck.isWatertight, false);
      assert.ok(threeTriCheck.openEdgeCount > 0);

      // Two closed cubes touching along a single shared edge (4 triangles on 1 edge: 2 forward, 2 reverse).
      const cubeLeft = new THREE.BoxGeometry(10, 10, 10).toNonIndexed();
      cubeLeft.translate(-5, -5, 5);
      const cubeRight = new THREE.BoxGeometry(10, 10, 10).toNonIndexed();
      cubeRight.translate(5, 5, 5);
      const leftArr = cubeLeft.getAttribute('position').array as Float32Array;
      const rightArr = cubeRight.getAttribute('position').array as Float32Array;
      const sharedEdgeArr = new Float32Array(leftArr.length + rightArr.length);
      sharedEdgeArr.set(leftArr, 0);
      sharedEdgeArr.set(rightArr, leftArr.length);
      const sharedEdgeGeom = new THREE.BufferGeometry();
      sharedEdgeGeom.setAttribute('position', new THREE.BufferAttribute(sharedEdgeArr, 3));
      const sharedEdgeCheck = analyzePrintability(sharedEdgeGeom);
      assert.equal(sharedEdgeCheck.totalTriangleCount, 24);
      assert.equal(sharedEdgeCheck.isWatertight, false);
      assert.equal(sharedEdgeCheck.openEdgeCount, 1);

      closedBox.dispose();
      nonIndexed.dispose();
      openBox.dispose();
      nonManifoldThreeTri.dispose();
      cubeLeft.dispose();
      cubeRight.dispose();
      sharedEdgeGeom.dispose();
    });
  });

  describe('4. Full Customizer (scadParams.ts)', () => {
    it('extracts number, string, boolean, string enum, and labeled numeric enum while skipping $fn, comments, multi-line strings, and locals', () => {
      const scadCode = [
        '$fn = 48;',
        '$fa = 12;',
        '// comment_ignored = 99;',
        '/* block_num = 42;',
        '   block_bool = true;',
        '   block_str = "hidden"; */',
        '  width = 40; // [10:0.5:120]',
        'height = 25; // Overall height',
        'label_text = "Hello \\"World\\" \\\\ 1"; // Top engraving',
        'add_rim = true; // [Enable Rim]',
        'corner_style = "round"; // [round, square, chamfer]',
        'preset_size = 10; // [10:Small, 20:Large, 30:Extra Large]',
        'multi_note = "line one',
        '  fake_num = 123;',
        '  fake_bool = false;',
        '";',
        'module inner_part() {',
        '  local_width = 88;',
        '  local_flag = false;',
        '  local_name = "nope";',
        '  cube([width, height, 10]);',
        '}',
        'inner_part();',
      ].join('\n');

      const params = extractCustomizerParams(scadCode);
      assert.deepEqual(
        params.map((p) => p.name),
        ['width', 'height', 'label_text', 'add_rim', 'corner_style', 'preset_size'],
      );

      const widthParam = findParamByName(params, 'width');
      assert.equal(widthParam.kind, 'number');
      assert.equal(widthParam.value, 40);
      assert.equal(widthParam.min, 10);
      assert.equal(widthParam.step, 0.5);
      assert.equal(widthParam.max, 120);

      const heightParam = findParamByName(params, 'height');
      assert.equal(heightParam.kind, 'number');
      assert.equal(heightParam.value, 25);

      const labelParam = findParamByName(params, 'label_text');
      assert.equal(labelParam.kind, 'string');
      assert.equal(labelParam.value, 'Hello "World" \\ 1');
      assert.equal(labelParam.comment, 'Top engraving');

      const rimParam = findParamByName(params, 'add_rim');
      assert.equal(rimParam.kind, 'boolean');
      assert.equal(rimParam.value, true);

      const cornerParam = findParamByName(params, 'corner_style');
      assert.equal(cornerParam.kind, 'enum');
      assert.equal(cornerParam.valueType, 'string');
      assert.equal(cornerParam.value, 'round');
      assert.deepEqual(cornerParam.options, [
        { value: 'round', label: 'round' },
        { value: 'square', label: 'square' },
        { value: 'chamfer', label: 'chamfer' },
      ]);

      const presetParam = findParamByName(params, 'preset_size');
      assert.equal(presetParam.kind, 'enum');
      assert.equal(presetParam.valueType, 'number');
      assert.equal(presetParam.value, 10);
      assert.deepEqual(presetParam.options, [
        { value: 10, label: 'Small' },
        { value: 20, label: 'Large' },
        { value: 30, label: 'Extra Large' },
      ]);

      const legacyNumeric = extractScadParameters(scadCode);
      assert.deepEqual(
        legacyNumeric.map((p) => p.name),
        ['width', 'height'],
      );
    });

    it('updates all 4 param kinds cleanly, strips control chars, escapes quotes/backslashes, preserves formatting, and round-trips losslessly', () => {
      const initial = [
        '  width = 40; // [10:0.5:120]',
        'label_text = "PrintSmith"; // Top engraving',
        'add_rim = true; // Enable rim',
        'corner_style = "round"; // [round, square]',
        'preset_size = 10; // [10:Small, 20:Large]',
        'cube([width, preset_size, 5]);',
      ].join('\r\n');

      let updated = updateCustomizerParam(initial, 'width', 65.5);
      updated = updateCustomizerParam(updated, 'label_text', 'Line1\n\t\x00"Quote"\\Slash\x7f');
      updated = updateCustomizerParam(updated, 'add_rim', false);
      updated = updateCustomizerParam(updated, 'corner_style', 'square');
      updated = updateCustomizerParam(updated, 'preset_size', 20);

      assert.ok(updated.includes('\r\n'), 'CRLF line endings must be preserved');
      const lines = updated.split('\r\n');
      assert.equal(lines[0], '  width = 65.5; // [10:0.5:120]');
      assert.equal(lines[1], 'label_text = "Line1\\"Quote\\"\\\\Slash"; // Top engraving');
      assert.equal(lines[2], 'add_rim = false; // Enable rim');
      assert.equal(lines[3], 'corner_style = "square"; // [round, square]');
      assert.equal(lines[4], 'preset_size = 20; // [10:Small, 20:Large]');
      assert.equal(lines[5], 'cube([width, preset_size, 5]);');

      const reparsed = extractCustomizerParams(updated);
      assert.equal(findParamByName(reparsed, 'width').value, 65.5);
      assert.equal(findParamByName(reparsed, 'label_text').value, 'Line1"Quote"\\Slash');
      assert.equal(findParamByName(reparsed, 'add_rim').value, false);
      assert.equal(findParamByName(reparsed, 'corner_style').value, 'square');
      assert.equal(findParamByName(reparsed, 'preset_size').value, 20);

      const legacyUpdated = updateScadParameter(updated, 'width', 72);
      assert.equal(findParamByName(extractCustomizerParams(legacyUpdated), 'width').value, 72);

      assert.throws(() => updateCustomizerParam(updated, 'label_text', 'x'.repeat(81)), /80/);
      assert.throws(() => updateCustomizerParam(updated, 'width', Number.NaN), /finite/i);
      assert.throws(() => updateCustomizerParam(updated, 'width', '65'), /numeric/i);
      assert.throws(() => updateCustomizerParam(updated, 'add_rim', 'true'), /boolean/i);
      assert.throws(() => updateCustomizerParam(updated, 'label_text', 42), /string/i);
      assert.throws(() => updateCustomizerParam(updated, 'preset_size', '20'), /numeric/i);
      assert.throws(() => updateCustomizerParam(updated, 'corner_style', 1), /string/i);
    });
  });

  describe('5. Extended 3D Transforms with OpenSCAD Manifold WASM & Bundled Fonts', () => {
    it('compiles Lay Flat, Drop to Bed, Resize (mm), Drill Hole, and Text Stamp (emboss/deboss) through real @lofcz/openscad-wasm', async () => {
      // 5a. Lay Flat: tilted 45-deg block -> rotated back so bottom face sits flat at minZ
      const tiltedScad = 'rotate([45, 0, 0]) cube([20, 20, 10]);';
      const tiltedStl = await compileScadToBinaryStl(tiltedScad, [], false);
      const tiltedFaces = readBinaryStlTriangles(tiltedStl);
      let pickedNormal: { x: number; y: number; z: number } | null = null;
      for (const face of tiltedFaces) {
        if (face.normal.y > 0.5 && face.normal.z < -0.5) {
          pickedNormal = face.normal;
          break;
        }
      }
      assert.ok(pickedNormal !== null, 'expected tilted bottom face normal on 45-deg rotated cube');

      const laidFlatScad = applyScadLayFlat(tiltedScad, pickedNormal);
      const flatStl = await compileScadToBinaryStl(laidFlatScad, [], false);
      const flatMeta = validateCadBuffer(Buffer.from(flatStl), 'stl');
      assertNear(flatMeta.sizeX, 20, 1e-3, 'layFlat sizeX');
      assertNear(flatMeta.sizeY, 20, 1e-3, 'layFlat sizeY');
      assertNear(flatMeta.sizeZ, 10, 1e-3, 'layFlat sizeZ');

      const flatFaces = readBinaryStlTriangles(flatStl);
      let bottomFaceCount = 0;
      for (const face of flatFaces) {
        if (face.normal.z < -0.999) {
          bottomFaceCount += 1;
          for (const vertex of face.vertices) {
            assertNear(vertex.z, flatMeta.bboxMinZ, 1e-3, 'layFlat bottom face Z');
          }
        }
      }
      assert.equal(bottomFaceCount, 2, 'laid-flat cube must have 2 coplanar triangles at minZ');

      // 5b. Drop to Bed: floating block at Z=15 -> minZ === 0
      const floatingScad = 'translate([0, 0, 15]) cube(10);';
      const floatingStl = await compileScadToBinaryStl(floatingScad, [], false);
      const floatingMeta = validateCadBuffer(Buffer.from(floatingStl), 'stl');
      assertNear(floatingMeta.bboxMinZ, 15, 1e-4, 'floating minZ before drop');

      const droppedScad = applyScadDropToBed(floatingScad, floatingMeta.bboxMinZ);
      const droppedStl = await compileScadToBinaryStl(droppedScad, [], false);
      const droppedMeta = validateCadBuffer(Buffer.from(droppedStl), 'stl');
      assertNear(droppedMeta.bboxMinZ, 0, 1e-4, 'dropped minZ');
      assertNear(droppedMeta.sizeZ, 10, 1e-4, 'dropped sizeZ');
      const droppedParsed = parseAndCenterStl(droppedStl);
      assert.equal(analyzePrintability(droppedParsed.geometry).floatingIslandCount, 0);
      droppedParsed.geometry.dispose();
      assert.equal(applyScadDropToBed(droppedScad, 0), droppedScad);

      // 5c. Resize to mm (lock-aspect & per-axis)
      const boxScad = 'cube([10, 20, 5]);';
      const lockedResizeScad = applyScadResizeToMm(
        boxScad,
        { x: 10, y: 20, z: 5 },
        { x: 25, y: null, z: null },
        true,
      );
      const lockedMeta = validateCadBuffer(
        Buffer.from(await compileScadToBinaryStl(lockedResizeScad, [], false)),
        'stl',
      );
      assertNear(lockedMeta.sizeX, 25, 1e-3, 'locked resize sizeX');
      assertNear(lockedMeta.sizeY, 50, 1e-3, 'locked resize sizeY');
      assertNear(lockedMeta.sizeZ, 12.5, 1e-3, 'locked resize sizeZ');

      const perAxisResizeScad = applyScadResizeToMm(
        boxScad,
        { x: 10, y: 20, z: 5 },
        { x: 30, y: 15, z: 12 },
        false,
      );
      const perAxisMeta = validateCadBuffer(
        Buffer.from(await compileScadToBinaryStl(perAxisResizeScad, [], false)),
        'stl',
      );
      assertNear(perAxisMeta.sizeX, 30, 1e-3, 'per-axis resize sizeX');
      assertNear(perAxisMeta.sizeY, 15, 1e-3, 'per-axis resize sizeY');
      assertNear(perAxisMeta.sizeZ, 12, 1e-3, 'per-axis resize sizeZ');

      // 5d. Drill Hole: reduces volume by exact cylinder($fn=48) cutout
      const blockScad = 'cube([20, 20, 10]);';
      const drilledScad = applyScadDrillHole(
        blockScad,
        { x: 10, y: 10, z: 10 },
        6,
        { minZ: 0, maxZ: 10 },
      );
      const drilledStl = await compileScadToBinaryStl(drilledScad, [], false);
      const drilledParsed = parseAndCenterStl(drilledStl);
      const drilledStats = computeStlPrintStats(drilledParsed.geometry);
      const drilledPrint = analyzePrintability(drilledParsed.geometry);
      const polygonHoleVolCm3 = ((48 / 2) * 3 * 3 * Math.sin((2 * Math.PI) / 48) * 10) / 1000;
      const expectedDrilledVolCm3 = 4.0 - polygonHoleVolCm3;
      assertNear(drilledStats.volumeCm3, expectedDrilledVolCm3, 0.005, 'drilled block volumeCm3');
      assert.equal(drilledPrint.isWatertight, true, 'drilled mesh must remain watertight');
      assert.equal(drilledPrint.openEdgeCount, 0);
      drilledParsed.geometry.dispose();

      // 5e. Text Stamp (emboss & deboss) with bundled OpenSCAD fonts
      const plateScad = 'cube([40, 20, 10]);';
      const plateStl = await compileScadToBinaryStl(plateScad, [], false);
      const plateMeta = validateCadBuffer(Buffer.from(plateStl), 'stl');
      const plateParsed = parseAndCenterStl(plateStl);
      const baseVolumeCm3 = computeStlPrintStats(plateParsed.geometry).volumeCm3;
      plateParsed.geometry.dispose();
      assertNear(baseVolumeCm3, 8.0, 0.002, 'base plate volumeCm3');

      const embossScad = applyScadTextStamp(
        plateScad,
        'HI',
        'emboss',
        8,
        2,
        { x: 20, y: 10 },
        plateMeta.bboxMaxZ,
      );
      const embossStl = await compileScadToBinaryStl(embossScad, [], true);
      const embossMeta = validateCadBuffer(Buffer.from(embossStl), 'stl');
      const embossParsed = parseAndCenterStl(embossStl);
      const embossStats = computeStlPrintStats(embossParsed.geometry);
      const embossPrint = analyzePrintability(embossParsed.geometry);
      assertNear(embossMeta.bboxMaxZ, 12, 1e-3, 'emboss maxZ');
      assertNear(embossMeta.sizeZ, 12, 1e-3, 'emboss sizeZ');
      assert.ok(embossStats.volumeCm3 > baseVolumeCm3, 'emboss must increase volume');
      assert.equal(embossPrint.isWatertight, true, 'emboss must be watertight');
      assert.equal(embossPrint.floatingIslandCount, 0);
      embossParsed.geometry.dispose();

      const debossScad = applyScadTextStamp(
        plateScad,
        'HI',
        'deboss',
        8,
        2,
        { x: 20, y: 10 },
        plateMeta.bboxMaxZ,
      );
      const debossStl = await compileScadToBinaryStl(debossScad, [], true);
      const debossMeta = validateCadBuffer(Buffer.from(debossStl), 'stl');
      const debossParsed = parseAndCenterStl(debossStl);
      const debossStats = computeStlPrintStats(debossParsed.geometry);
      const debossPrint = analyzePrintability(debossParsed.geometry);
      assertNear(debossMeta.bboxMaxZ, 10, 1e-3, 'deboss maxZ');
      assert.ok(debossStats.volumeCm3 < baseVolumeCm3, 'deboss must decrease volume');
      assert.equal(debossPrint.isWatertight, true, 'deboss must be watertight');
      assert.equal(debossPrint.floatingIslandCount, 0);
      debossParsed.geometry.dispose();
    });

    it('throws clean errors on invalid transform inputs', () => {
      const validScad = 'cube(10);';

      assert.throws(
        () => applyScadLayFlat(validScad, { x: 0, y: 0, z: 0 }),
        /non-zero/i,
      );
      assert.throws(
        () => applyScadLayFlat(validScad, { x: Number.NaN, y: 0, z: 1 }),
        /finite/i,
      );
      assert.throws(() => applyScadLayFlat('   ', { x: 0, y: 0, z: 1 }), /empty/i);

      assert.throws(() => applyScadDropToBed(validScad, Number.POSITIVE_INFINITY), /finite/i);

      assert.throws(
        () =>
          applyScadResizeToMm(
            validScad,
            { x: 10, y: 10, z: 10 },
            { x: null, y: null, z: null },
            false,
          ),
        /target millimeter/i,
      );
      assert.throws(
        () =>
          applyScadResizeToMm(
            validScad,
            { x: 10, y: 10, z: 10 },
            { x: 0.05, y: null, z: null },
            true,
          ),
        /between 0\.1 mm and 5000 mm/i,
      );
      assert.throws(
        () =>
          applyScadResizeToMm(
            validScad,
            { x: 10, y: 10, z: 10 },
            { x: 5001, y: null, z: null },
            false,
          ),
        /between 0\.1 mm and 5000 mm/i,
      );

      assert.throws(
        () => applyScadDrillHole(validScad, { x: 5, y: 5, z: 10 }, 0.4, { minZ: 0, maxZ: 10 }),
        /diameter/i,
      );
      assert.throws(
        () => applyScadDrillHole(validScad, { x: 5, y: 5, z: 10 }, 201, { minZ: 0, maxZ: 10 }),
        /diameter/i,
      );
      assert.throws(
        () => applyScadDrillHole(validScad, { x: 5, y: 5, z: 10 }, 4, { minZ: 10, maxZ: 10 }),
        /maxZ/i,
      );

      assert.throws(
        () => applyScadTextStamp(validScad, '', 'emboss', 8, 2, { x: 5, y: 5 }, 10),
        /between 1 and 40/i,
      );
      assert.throws(
        () => applyScadTextStamp(validScad, '\x00\n\t\x7f  ', 'emboss', 8, 2, { x: 5, y: 5 }, 10),
        /between 1 and 40/i,
      );
      assert.throws(
        () =>
          applyScadTextStamp(validScad, 'A'.repeat(41), 'deboss', 8, 2, { x: 5, y: 5 }, 10),
        /between 1 and 40/i,
      );
      assert.throws(
        () => applyScadTextStamp(validScad, 'OK', 'emboss', 1.5, 2, { x: 5, y: 5 }, 10),
        /font size/i,
      );
      assert.throws(
        () => applyScadTextStamp(validScad, 'OK', 'deboss', 8, 0.1, { x: 5, y: 5 }, 10),
        /depth/i,
      );
      assert.throws(
        () => applyScadTextStamp(validScad, 'OK', 'deboss', 8, 21, { x: 5, y: 5 }, 10),
        /depth/i,
      );
    });
  });

  describe('6. Line Diff Engine (lineDiff.ts)', () => {
    it('handles identical inputs, insertions, deletions, modifications, CRLF normalization, and exact lossless reconstruction', () => {
      const sameText = 'width = 20;\nheight = 10;\ncube([width, width, height]);\n';
      const identical = computeLineDiff(sameText, sameText);
      assert.equal(identical.addedCount, 0);
      assert.equal(identical.removedCount, 0);
      assert.equal(identical.lines.length, 3);
      assert.ok(identical.lines.every((l) => l.kind === 'same'));

      const emptyDiff = computeLineDiff('', '');
      assert.deepEqual(emptyDiff, { lines: [], addedCount: 0, removedCount: 0 });

      const oldCrlf = 'a = 1;\r\nb = 2;\r\nc = 3;\r\nd = 4;\r\n';
      const newText = 'a = 1;\nb = 20;\nc = 3;\ne = 5;\nf = 6;\n';
      const summary = computeLineDiff(oldCrlf, newText);
      assert.equal(summary.removedCount, 2);
      assert.equal(summary.addedCount, 3);
      assert.deepEqual(reconstructLines(summary.lines, 'old'), ['a = 1;', 'b = 2;', 'c = 3;', 'd = 4;']);
      assert.deepEqual(reconstructLines(summary.lines, 'new'), [
        'a = 1;',
        'b = 20;',
        'c = 3;',
        'e = 5;',
        'f = 6;',
      ]);

      // Pure CRLF vs LF equivalence on identical content
      const crlfVsLf = computeLineDiff('x = 1;\r\ny = 2;\r\n', 'x = 1;\ny = 2;\n');
      assert.equal(crlfVsLf.addedCount, 0);
      assert.equal(crlfVsLf.removedCount, 0);
      assert.equal(crlfVsLf.lines.length, 2);
    });

    it('uses fast greedy fallback on >2000 middle lines while reconstructing both inputs accurately', () => {
      const oldLines: string[] = ['// start-old'];
      const newLines: string[] = ['// start-new'];
      let idx = 1;
      while (idx <= 2500) {
        if (idx % 100 === 0) {
          oldLines.push(`old_only_${idx}();`);
          newLines.push(`new_only_${idx}();`);
          newLines.push(`extra_new_${idx}();`);
        } else {
          const shared = `line_${idx} = ${idx};`;
          oldLines.push(shared);
          newLines.push(shared);
        }
        idx += 1;
      }
      oldLines.push('// end-old');
      newLines.push('// end-new');

      const startMs = performance.now();
      const largeDiff = computeLineDiff(oldLines.join('\n'), newLines.join('\n'));
      const elapsedMs = performance.now() - startMs;

      assert.ok(elapsedMs < 500, `large diff took ${elapsedMs.toFixed(1)} ms, expected < 500 ms`);
      assert.equal(largeDiff.removedCount, 27);
      assert.equal(largeDiff.addedCount, 52);
      assert.deepEqual(reconstructLines(largeDiff.lines, 'old'), oldLines);
      assert.deepEqual(reconstructLines(largeDiff.lines, 'new'), newLines);
    });
  });
});
