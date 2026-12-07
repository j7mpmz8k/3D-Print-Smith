import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import OpenSCAD from '@lofcz/openscad-wasm';
import { addFonts } from '@lofcz/openscad-wasm/fonts';
import * as THREE from 'three';
import { strFromU8, unzipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js';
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
import {
  OpenScadRenderer,
  RenderCancelledError,
} from '../../client/src/lib/openScadRenderer';
import type {
  RenderWorkerRequest,
  RenderWorkerResponse,
} from '../../client/src/workers/openscadWorker';
import { analyzePrintability } from '../../client/src/lib/printabilityCheck';
import {
  extractCustomizerParams,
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

let cachedOpenScadWasmBuffer: ArrayBuffer | null = null;

interface StlFaceSample {
  normal: { x: number; y: number; z: number };
  vertices: { x: number; y: number; z: number }[];
}

interface CapturedDownload {
  fileName: string;
  blob: Blob;
  url: string;
  revoked: boolean;
}

interface XmlAttr {
  name: string;
  value: string;
}

class MinimalXmlElement {
  nodeName: string;
  attributes: XmlAttr[];
  children: MinimalXmlElement[];
  textContent: string;

  constructor(nodeName: string, attributes: XmlAttr[]) {
    this.nodeName = nodeName;
    this.attributes = attributes;
    this.children = [];
    this.textContent = '';
  }

  getAttribute(targetName: string): string | null {
    for (const attr of this.attributes) {
      if (attr.name === targetName) {
        return attr.value;
      }
    }
    return null;
  }

  querySelector(selector: string): MinimalXmlElement | null {
    const matches = this.querySelectorAll(selector);
    return matches.length > 0 ? matches[0] : null;
  }

  querySelectorAll(selector: string): MinimalXmlElement[] {
    const parts = selector.trim().split(/\s+/);
    let currentNodes: MinimalXmlElement[] = [this];

    for (const part of parts) {
      const targetTag = part.toLowerCase();
      const nextNodes: MinimalXmlElement[] = [];
      for (const node of currentNodes) {
        collectDescendantsByTag(node, targetTag, nextNodes);
      }
      currentNodes = nextNodes;
    }

    return currentNodes;
  }
}

class MinimalXmlDocument {
  documentElement: MinimalXmlElement;

  constructor(root: MinimalXmlElement) {
    this.documentElement = root;
  }

  querySelector(selector: string): MinimalXmlElement | null {
    if (this.documentElement.nodeName.toLowerCase() === selector.trim().toLowerCase()) {
      return this.documentElement;
    }
    return this.documentElement.querySelector(selector);
  }

  querySelectorAll(selector: string): MinimalXmlElement[] {
    const trimmed = selector.trim();
    const results: MinimalXmlElement[] = [];
    if (this.documentElement.nodeName.toLowerCase() === trimmed.toLowerCase()) {
      results.push(this.documentElement);
    }
    for (const match of this.documentElement.querySelectorAll(trimmed)) {
      results.push(match);
    }
    return results;
  }
}

class MinimalDomParser {
  parseFromString(xmlText: string, _mimeType: string): MinimalXmlDocument {
    return parseMinimalXml(xmlText);
  }
}

function collectDescendantsByTag(
  parent: MinimalXmlElement,
  lowerTagName: string,
  out: MinimalXmlElement[],
): void {
  for (const child of parent.children) {
    if (child.nodeName.toLowerCase() === lowerTagName) {
      out.push(child);
    }
    collectDescendantsByTag(child, lowerTagName, out);
  }
}

function decodeBasicXmlEntities(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseXmlAttributes(attrSource: string): XmlAttr[] {
  const attrs: XmlAttr[] = [];
  const attrPattern = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*"([^"]*)"/g;
  for (const match of attrSource.matchAll(attrPattern)) {
    attrs.push({
      name: match[1],
      value: decodeBasicXmlEntities(match[2]),
    });
  }
  return attrs;
}

function parseMinimalXml(xmlText: string): MinimalXmlDocument {
  const cleaned = xmlText
    .replace(/<\?xml[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const tagPattern = /<\/?([a-zA-Z_:][a-zA-Z0-9_.:-]*)([^>]*?)(\/?)>/g;
  const stack: MinimalXmlElement[] = [];
  let root: MinimalXmlElement | null = null;
  let lastIndex = 0;

  for (const match of cleaned.matchAll(tagPattern)) {
    const matchIndex = match.index === undefined ? 0 : match.index;
    const fullToken = match[0];
    const tagName = match[1];
    const attrPart = match[2];
    const selfClosing = match[3] === '/';
    const isClosing = fullToken.startsWith('</');

    if (stack.length > 0 && matchIndex > lastIndex) {
      const textChunk = cleaned.slice(lastIndex, matchIndex).trim();
      if (textChunk.length > 0) {
        stack[stack.length - 1].textContent += decodeBasicXmlEntities(textChunk);
      }
    }
    lastIndex = matchIndex + fullToken.length;

    if (isClosing) {
      if (stack.length > 0) {
        stack.pop();
      }
      continue;
    }

    const element = new MinimalXmlElement(tagName, parseXmlAttributes(attrPart));
    if (stack.length > 0) {
      stack[stack.length - 1].children.push(element);
    } else if (root === null) {
      root = element;
    }
    if (!selfClosing) {
      stack.push(element);
    }
  }

  if (root === null) {
    root = new MinimalXmlElement('empty', []);
  }
  return new MinimalXmlDocument(root);
}

async function withMinimalDomParser<T>(work: () => Promise<T> | T): Promise<T> {
  const globalRecord = globalThis as Record<string, unknown>;
  const previousDomParser = globalRecord.DOMParser;
  globalRecord.DOMParser = MinimalDomParser;
  try {
    return await work();
  } finally {
    if (previousDomParser === undefined) {
      delete globalRecord.DOMParser;
    } else {
      globalRecord.DOMParser = previousDomParser;
    }
  }
}

function getOpenScadWasmBuffer(): ArrayBuffer {
  if (cachedOpenScadWasmBuffer === null) {
    const raw = readFileSync(OPENSCAD_WASM_PATH);
    const buffer = new ArrayBuffer(raw.byteLength);
    new Uint8Array(buffer).set(raw);
    cachedOpenScadWasmBuffer = buffer;
  }
  return cachedOpenScadWasmBuffer;
}

async function compileScadToBinaryStl(
  scadCode: string,
  withFonts: boolean,
): Promise<{ exitCode: number; stlBuffer: ArrayBuffer | null; stderr: string }> {
  const stderrLines: string[] = [];
  const wasmBuffer = getOpenScadWasmBuffer();

  const instance = await OpenSCAD({
    noInitialRun: true,
    print: () => {},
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
    return { exitCode, stlBuffer: null, stderr };
  }

  const rawBytes = instance.FS.readFile('/output.stl', { encoding: 'binary' });
  const copyBuffer = new ArrayBuffer(rawBytes.byteLength);
  new Uint8Array(copyBuffer).set(rawBytes);
  return { exitCode, stlBuffer: copyBuffer, stderr };
}

async function compileNonEmptyStlBuffer(scadCode: string, withFonts: boolean): Promise<ArrayBuffer> {
  const outcome = await compileScadToBinaryStl(scadCode, withFonts);
  assert.equal(outcome.exitCode, 0, `OpenSCAD failed:\n${outcome.stderr}\nCode:\n${scadCode}`);
  assert.ok(outcome.stlBuffer !== null && outcome.stlBuffer.byteLength > STL_HEADER_BYTES);
  const view = new DataView(outcome.stlBuffer);
  assert.ok(view.getUint32(80, true) > 0, 'Expected non-empty binary STL');
  return outcome.stlBuffer;
}

function assertNear(actual: number, expected: number, tolerance: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${actual} to be within ${tolerance} of ${expected}`,
  );
}

function buildPatternGrid(width: number, height: number): Uint8Array {
  const grid = new Uint8Array(width * height);
  let row = 0;
  while (row < height) {
    let col = 0;
    while (col < width) {
      grid[row * width + col] = ((row * 37 + col * 73) % 256);
      col += 1;
    }
    row += 1;
  }
  return grid;
}

function readBinaryStlTriangles(stlBuffer: ArrayBuffer): StlFaceSample[] {
  const view = new DataView(stlBuffer);
  const triCount = view.getUint32(80, true);
  assert.equal(stlBuffer.byteLength, STL_HEADER_BYTES + triCount * STL_TRIANGLE_BYTES);
  const faces: StlFaceSample[] = [];
  let triIndex = 0;
  while (triIndex < triCount) {
    const base = STL_HEADER_BYTES + triIndex * STL_TRIANGLE_BYTES;
    const nx = view.getFloat32(base, true);
    const ny = view.getFloat32(base + 4, true);
    const nz = view.getFloat32(base + 8, true);
    assert.ok(Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz));
    const vertices: { x: number; y: number; z: number }[] = [];
    let vIdx = 0;
    while (vIdx < 3) {
      const vBase = base + 12 + vIdx * 12;
      const vx = view.getFloat32(vBase, true);
      const vy = view.getFloat32(vBase + 4, true);
      const vz = view.getFloat32(vBase + 8, true);
      assert.ok(Number.isFinite(vx) && Number.isFinite(vy) && Number.isFinite(vz));
      vertices.push({ x: vx, y: vy, z: vz });
      vIdx += 1;
    }
    faces.push({ normal: { x: nx, y: ny, z: nz }, vertices });
    triIndex += 1;
  }
  return faces;
}

function buildNonIndexedGeometry(triangles: number[][]): THREE.BufferGeometry {
  const positions = new Float32Array(triangles.length * 9);
  for (const [triIdx, tri] of triangles.entries()) {
    const base = triIdx * 9;
    let i = 0;
    while (i < 9) {
      positions[base + i] = tri[i];
      i += 1;
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  return geometry;
}

function buildClosedBoxTriangles(
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
): number[][] {
  return [
    // Bottom (-Z)
    [x0, y0, z0, x1, y1, z0, x1, y0, z0],
    [x0, y0, z0, x0, y1, z0, x1, y1, z0],
    // Top (+Z)
    [x0, y0, z1, x1, y0, z1, x1, y1, z1],
    [x0, y0, z1, x1, y1, z1, x0, y1, z1],
    // Front (-Y)
    [x0, y0, z0, x1, y0, z0, x1, y0, z1],
    [x0, y0, z0, x1, y0, z1, x0, y0, z1],
    // Back (+Y)
    [x1, y1, z0, x0, y1, z0, x0, y1, z1],
    [x1, y1, z0, x0, y1, z1, x1, y1, z1],
    // Left (-X)
    [x0, y1, z0, x0, y0, z0, x0, y0, z1],
    [x0, y1, z0, x0, y0, z1, x0, y1, z1],
    // Right (+X)
    [x1, y0, z0, x1, y1, z0, x1, y1, z1],
    [x1, y0, z0, x1, y1, z1, x1, y0, z1],
  ];
}

function reconstructLines(lines: DiffLine[], side: 'old' | 'new'): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (side === 'old' && (line.kind === 'same' || line.kind === 'remove')) {
      out.push(line.text);
    } else if (side === 'new' && (line.kind === 'same' || line.kind === 'add')) {
      out.push(line.text);
    }
  }
  return out;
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

async function withMockBrowserDownloads(
  work: (downloads: CapturedDownload[]) => Promise<void>,
): Promise<void> {
  const downloads: CapturedDownload[] = [];
  const globalRecord = globalThis as Record<string, unknown>;
  const origDoc = globalRecord.document;
  const origWin = globalRecord.window;
  const origFileReader = globalRecord.FileReader;
  const origCreateObjUrl = URL.createObjectURL;
  const origRevokeObjUrl = URL.revokeObjectURL;

  globalRecord.FileReader = ScopedFileReader;

  let nextId = 1;
  URL.createObjectURL = (obj: Blob | MediaSource): string => {
    const url = `blob:m10-challenge-${nextId}`;
    nextId += 1;
    if (obj instanceof Blob) {
      downloads.push({ fileName: '', blob: obj, url, revoked: false });
    }
    return url;
  };
  URL.revokeObjectURL = (url: string): void => {
    for (const item of downloads) {
      if (item.url === url) {
        item.revoked = true;
      }
    }
  };

  globalRecord.document = {
    body: {
      appendChild: () => {},
      removeChild: () => {},
    },
    createElement: (tag: string) => {
      assert.equal(tag, 'a');
      const anchor = {
        href: '',
        download: '',
        style: { display: '' },
        click: () => {
          for (const item of downloads) {
            if (item.url === anchor.href) {
              item.fileName = anchor.download;
            }
          }
        },
      };
      return anchor;
    },
  };

  globalRecord.window = {
    setTimeout: (fn: () => void) => {
      fn();
      return 1;
    },
  };

  try {
    await work(downloads);
  } finally {
    URL.createObjectURL = origCreateObjUrl;
    URL.revokeObjectURL = origRevokeObjUrl;
    if (origDoc === undefined) {
      delete globalRecord.document;
    } else {
      globalRecord.document = origDoc;
    }
    if (origWin === undefined) {
      delete globalRecord.window;
    } else {
      globalRecord.window = origWin;
    }
    if (origFileReader === undefined) {
      delete globalRecord.FileReader;
    } else {
      globalRecord.FileReader = origFileReader;
    }
  }
}

function findParam(params: CustomizerParam[], name: string): CustomizerParam {
  for (const param of params) {
    if (param.name === name) {
      return param;
    }
  }
  assert.fail(`Expected parameter "${name}" to be extracted`);
}

describe('Milestone 10 Adversarial Challenge Probes', () => {
  describe('1. Curved & Cylinder Lithophane STL Generator (curvedLithophane.ts)', () => {
    it('generates watertight seated meshes at 60 deg and 240 deg arc extremes and respects invert=false vs invert=true relief polarity', () => {
      const grid = new Uint8Array([0, 255, 255, 0, 128, 64, 192, 32, 255]);
      for (const arcDegrees of [60, 240]) {
        const invTrueBuf = generateCurvedLithophaneStl(grid, 3, 3, {
          shape: 'arc',
          widthMm: 90,
          minThicknessMm: 0.8,
          maxThicknessMm: 3.2,
          invert: true,
          borderMm: 0,
          arcDegrees,
        });
        const invFalseBuf = generateCurvedLithophaneStl(grid, 3, 3, {
          shape: 'arc',
          widthMm: 90,
          minThicknessMm: 0.8,
          maxThicknessMm: 3.2,
          invert: false,
          borderMm: 0,
          arcDegrees,
        });

        const metaTrue = validateCadBuffer(Buffer.from(invTrueBuf), 'stl');
        const metaFalse = validateCadBuffer(Buffer.from(invFalseBuf), 'stl');
        assertNear(metaTrue.bboxMinZ, 0, 1e-5, `arc ${arcDegrees} minZ`);
        assertNear(metaTrue.sizeZ, 90, 1e-2, `arc ${arcDegrees} height`);
        assertNear(metaFalse.bboxMinZ, 0, 1e-5, `arc ${arcDegrees} invert=false minZ`);

        // For 240 deg (> 180 deg), arc spans past ±90 deg on X (differing at most by thickness range)
        if (arcDegrees === 240) {
          assertNear(metaTrue.bboxMinX, -metaTrue.bboxMaxX, 3.0, '240 deg balanced X span');
        }

        // Top-left pixel is 0 (dark) and top-mid is 255 (bright), so outer radius
        // on the first triangle differs between invert=true and invert=false.
        const facesTrue = readBinaryStlTriangles(invTrueBuf);
        const facesFalse = readBinaryStlTriangles(invFalseBuf);
        assert.notDeepEqual(facesTrue[0].vertices, facesFalse[0].vertices);

        const parsedTrue = parseAndCenterStl(invTrueBuf);
        const parsedFalse = parseAndCenterStl(invFalseBuf);
        const printTrue = analyzePrintability(parsedTrue.geometry);
        const printFalse = analyzePrintability(parsedFalse.geometry);
        assert.equal(printTrue.isWatertight, true, `arc ${arcDegrees} invert=true watertight`);
        assert.equal(printTrue.openEdgeCount, 0);
        assert.equal(printFalse.isWatertight, true, `arc ${arcDegrees} invert=false watertight`);
        assert.equal(printFalse.openEdgeCount, 0);
        assert.ok(computeStlPrintStats(parsedTrue.geometry).volumeCm3 > 0);
        parsedTrue.geometry.dispose();
        parsedFalse.geometry.dispose();
      }
    });

    it('keeps tiny 2x2, narrow 2x50, wide 50x2, and overlapping-border (borderMm > width/2 or height/2) meshes watertight', () => {
      const cases: {
        w: number;
        h: number;
        options: CurvedLithophaneOptions;
      }[] = [
        {
          w: 2,
          h: 2,
          options: {
            shape: 'arc',
            widthMm: 20,
            minThicknessMm: 0.8,
            maxThicknessMm: 2.4,
            invert: true,
            borderMm: 0,
            arcDegrees: 120,
          },
        },
        {
          w: 2,
          h: 2,
          options: {
            shape: 'cylinder',
            widthMm: 30,
            minThicknessMm: 0.8,
            maxThicknessMm: 2.4,
            invert: false,
            borderMm: 0,
            arcDegrees: Number.NaN, // ignored on cylinder
          },
        },
        {
          w: 2,
          h: 50,
          options: {
            shape: 'cylinder',
            widthMm: 15,
            minThicknessMm: 0.6,
            maxThicknessMm: 2.0,
            invert: true,
            borderMm: 2,
            arcDegrees: 120,
          },
        },
        {
          w: 50,
          h: 2,
          options: {
            shape: 'arc',
            widthMm: 100,
            minThicknessMm: 0.6,
            maxThicknessMm: 2.5,
            invert: true,
            borderMm: 5, // heightMm = 4 mm => borderMm > heightMm / 2
            arcDegrees: 90,
          },
        },
        {
          w: 8,
          h: 8,
          options: {
            shape: 'arc',
            widthMm: 12,
            minThicknessMm: 0.5,
            maxThicknessMm: 3.0,
            invert: true,
            borderMm: 9, // borderMm > widthMm / 2 AND > heightMm / 2
            arcDegrees: 150,
          },
        },
      ];

      for (const testCase of cases) {
        const grid = buildPatternGrid(testCase.w, testCase.h);
        const stl = generateCurvedLithophaneStl(grid, testCase.w, testCase.h, testCase.options);
        const meta = validateCadBuffer(Buffer.from(stl), 'stl');
        assertNear(meta.bboxMinZ, 0, 1e-5, `${testCase.options.shape} ${testCase.w}x${testCase.h} minZ`);
        const parsed = parseAndCenterStl(stl);
        const printability = analyzePrintability(parsed.geometry);
        assert.equal(
          printability.isWatertight,
          true,
          `${testCase.options.shape} ${testCase.w}x${testCase.h} must be watertight`,
        );
        assert.equal(printability.openEdgeCount, 0);
        assert.ok(computeStlPrintStats(parsed.geometry).volumeCm3 > 0);
        parsed.geometry.dispose();
      }
    });

    it('preserves exact physical heightMm aspect ratio when downsampling oversized non-square grids below 450k triangles', () => {
      const srcW = 900;
      const srcH = 450; // 4 * 900 * 450 = 1,620,000 > 450,000
      const grid = buildPatternGrid(srcW, srcH);
      const stl = generateCurvedLithophaneStl(grid, srcW, srcH, {
        shape: 'cylinder',
        widthMm: 120,
        minThicknessMm: 0.8,
        maxThicknessMm: 2.8,
        invert: true,
        borderMm: 1.5,
        arcDegrees: 120,
      });
      const meta = validateCadBuffer(Buffer.from(stl), 'stl');
      assert.ok(meta.triangleCount <= MAX_LITHO_TRIANGLES);
      assertNear(meta.bboxMinZ, 0, 1e-5, 'downsampled minZ');
      assertNear(meta.sizeZ, 60, 1e-3, 'downsampled 2:1 physical height preserved');

      const parsed = parseAndCenterStl(stl);
      const printability = analyzePrintability(parsed.geometry);
      assert.equal(printability.isWatertight, true);
      assert.equal(printability.openEdgeCount, 0);
      parsed.geometry.dispose();
    });

    it('rejects equal/inverted thicknesses, NaN/Infinity, out-of-range dimensions/angles, non-integer grids, and mismatched buffers', () => {
      const grid4 = new Uint8Array([0, 80, 160, 255]);
      const validBase: CurvedLithophaneOptions = {
        shape: 'arc',
        widthMm: 80,
        minThicknessMm: 0.8,
        maxThicknessMm: 2.8,
        invert: true,
        borderMm: 1,
        arcDegrees: 120,
      };

      assert.throws(() =>
        generateCurvedLithophaneStl(grid4, 2, 2, {
          ...validBase,
          minThicknessMm: 2.0,
          maxThicknessMm: 2.0,
        }),
      );
      assert.throws(() =>
        generateCurvedLithophaneStl(grid4, 2, 2, {
          ...validBase,
          minThicknessMm: 2.5,
          maxThicknessMm: 2.0,
        }),
      );
      assert.throws(() =>
        generateCurvedLithophaneStl(grid4, 2, 2, { ...validBase, widthMm: Number.NaN }),
      );
      assert.throws(() =>
        generateCurvedLithophaneStl(grid4, 2, 2, {
          ...validBase,
          maxThicknessMm: Number.POSITIVE_INFINITY,
        }),
      );
      assert.throws(() =>
        generateCurvedLithophaneStl(grid4, 2, 2, { ...validBase, widthMm: 0 }),
      );
      assert.throws(() =>
        generateCurvedLithophaneStl(grid4, 2, 2, { ...validBase, widthMm: -20 }),
      );
      assert.throws(() =>
        generateCurvedLithophaneStl(grid4, 2, 2, { ...validBase, borderMm: -0.1 }),
      );
      assert.throws(() =>
        generateCurvedLithophaneStl(grid4, 2, 2, { ...validBase, borderMm: 10.1 }),
      );
      assert.throws(() =>
        generateCurvedLithophaneStl(grid4, 2, 2, { ...validBase, arcDegrees: 59.9 }),
      );
      assert.throws(() =>
        generateCurvedLithophaneStl(grid4, 2, 2, { ...validBase, arcDegrees: 240.1 }),
      );
      assert.throws(() => generateCurvedLithophaneStl(grid4, 2.5, 2, validBase));
      assert.throws(() => generateCurvedLithophaneStl(new Uint8Array(3), 2, 2, validBase));
    });
  });

  describe('2. .3MF Exporter Round-Trip & Edge Cases (meshExporter.ts)', () => {
    it('round-trips through Three.js ThreeMFLoader preserving millimeter coordinates, mesh name, and triangle count', async () => {
      const stl = await compileNonEmptyStlBuffer(
        'difference() { cube([24, 18, 10]); translate([12, 9, -1]) cylinder(h = 12, d = 6, $fn = 24); }',
        false,
      );
      const parsed = parseAndCenterStl(stl);
      const threeMfBytes = convertGeometryTo3mf(parsed.geometry);

      const loadedGroup = await withMinimalDomParser(() => {
        const loader = new ThreeMFLoader();
        const exactBuf = new Uint8Array(threeMfBytes.byteLength);
        exactBuf.set(threeMfBytes);
        return loader.parse(exactBuf.buffer);
      });

      const meshes: THREE.Mesh[] = [];
      loadedGroup.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          meshes.push(obj);
        }
      });
      assert.equal(meshes.length, 1, 'ThreeMFLoader must reconstruct 1 mesh object');
      assert.equal(meshes[0].name, 'PrintSmithModel');

      const roundTripGeom = meshes[0].geometry;
      roundTripGeom.computeBoundingBox();
      assert.ok(roundTripGeom.boundingBox !== null);
      const size = new THREE.Vector3();
      roundTripGeom.boundingBox.getSize(size);
      assertNear(size.x, 24, 1e-3, '3MF round-trip sizeX');
      assertNear(size.y, 18, 1e-3, '3MF round-trip sizeY');
      assertNear(size.z, 10, 1e-3, '3MF round-trip sizeZ');

      const origStats = computeStlPrintStats(parsed.geometry);
      const rtStats = computeStlPrintStats(roundTripGeom);
      assert.equal(rtStats.triangleCount, origStats.triangleCount);
      assertNear(rtStats.volumeCm3, origStats.volumeCm3, 1e-3, '3MF round-trip volume');

      roundTripGeom.dispose();
      parsed.geometry.dispose();
    });

    it('deduplicates -0/+0/sub-1e-9 coords, handles large 1e7/1e16 coords cleanly, skips mixed degenerate faces, and throws when all triangles degenerate', async () => {
      // Geometry where EVERY triangle collapses to degenerate after 3MF vertex quantization
      const allDegenerate = buildNonIndexedGeometry([
        [0, 0, 0, 1e-10, -0, 0, -1e-10, 0, 0],
        [5, 5, 5, 5, 5, 5, 5, 5, 10],
      ]);
      assert.throws(
        () => convertGeometryTo3mf(allDegenerate),
        /zero non-degenerate triangles/i,
      );
      allDegenerate.dispose();

      // Geometry mixing -0, +0, ±4e-10, large coords, and 1 degenerate triangle
      const mixed = buildNonIndexedGeometry([
        [-0, 0, -4e-10, 1e7, -0, 0, 0, 1e7, 0],
        [0, 4e-10, -0, 0, 1e7, 0, 0, 0, 1e16],
        [1, 1, 1, 1, 1, 1, 2, 2, 2], // degenerate -> skipped
      ]);
      const archive = convertGeometryTo3mf(mixed);
      const unzipped = unzipSync(archive);
      const modelXml = strFromU8(unzipped['3D/3dmodel.model']);

      // Must contain valid XML declaration, no "-0", and exactly 2 <triangle> elements
      assert.ok(!modelXml.includes('"-0"'), 'must normalize -0 to "0"');
      const vertexMatches = Array.from(modelXml.matchAll(/<vertex\s+/g));
      const triMatches = Array.from(modelXml.matchAll(/<triangle\s+/g));
      assert.equal(triMatches.length, 2, 'degenerate triangle must be skipped');
      // Origin vertex (-0,0,-4e-10) and (0,4e-10,-0) must deduplicate into 1 vertex
      // Total unique vertices across the 2 valid triangles = 4 ((0,0,0), (1e7,0,0), (0,1e7,0), (0,0,1e16))
      assert.equal(vertexMatches.length, 4, 'near-zero / -0 vertices must deduplicate');
      mixed.dispose();
    });

    it('normalizes whitespace, bare extensions, uppercase extensions, and cross-format stems consistently across all 4 formats', async () => {
      const box = new THREE.BoxGeometry(8, 8, 8);
      const dummyStl = new ArrayBuffer(STL_HEADER_BYTES + STL_TRIANGLE_BYTES);

      await withMockBrowserDownloads(async (downloads) => {
        await exportModelFile(dummyStl, box, '   ', 'stl');
        await exportModelFile(dummyStl, box, '   ', '3mf');
        await exportModelFile(dummyStl, box, ' .OBJ ', 'glb');
        await exportModelFile(dummyStl, box, ' .3MF ', 'obj');
        await exportModelFile(dummyStl, box, 'gear-v2.GLB', '3mf');
        await exportModelFile(dummyStl, box, 'gear-v2.3MF', 'stl');

        assert.deepEqual(
          downloads.map((d) => d.fileName),
          [
            'model.stl',
            'model.3mf',
            'model.glb',
            'model.obj',
            'gear-v2.3mf',
            'gear-v2.stl',
          ],
        );
        for (const item of downloads) {
          assert.equal(item.revoked, true);
        }
      });
      box.dispose();
    });
  });

  describe('3. Printability Watertight & Open-Edge Topology (printabilityCheck.ts)', () => {
    it('flags 3-face non-manifold fins, 4-face balanced pinch edges, same-direction reversed-winding seams, degenerate-only meshes, and 1-closed + 1-open island pairs', () => {
      // 1) 3-face non-manifold fin attached to bottom edge of closed box
      const boxWithFin = buildNonIndexedGeometry([
        ...buildClosedBoxTriangles(0, 0, 0, 10, 10, 10),
        [0, 0, 0, 10, 0, 0, 5, -5, 5],
      ]);
      const finRes = analyzePrintability(boxWithFin);
      assert.equal(finRes.isWatertight, false);
      assert.equal(finRes.openEdgeCount, 3); // 1 shared 3-face edge + 2 boundary fin edges
      boxWithFin.dispose();

      // 2) Two closed boxes sharing 1 edge (x=10, z=0, y in [0..10]):
      // Every edge has forward === reverse (balance === 0), yet shared edge has 4 half-edges!
      const pinchBoxes = buildNonIndexedGeometry([
        ...buildClosedBoxTriangles(0, 0, 0, 10, 10, 10),
        ...buildClosedBoxTriangles(10, 0, -10, 20, 10, 0),
      ]);
      const pinchRes = analyzePrintability(pinchBoxes);
      assert.equal(pinchRes.isWatertight, false, '4-face shared pinch edge is non-manifold');
      assert.equal(pinchRes.openEdgeCount, 1);
      pinchBoxes.dispose();

      // 3) Closed box whose top face (2 triangles) has reversed winding so its 4 perimeter
      // edges have 2 half-edges pointing in the SAME direction (forward=2, reverse=0)
      const baseBox = buildClosedBoxTriangles(0, 0, 0, 10, 10, 10);
      const flippedTopBoxTris = baseBox.map((tri, idx) => {
        if (idx === 2 || idx === 3) {
          return [tri[0], tri[1], tri[2], tri[6], tri[7], tri[8], tri[3], tri[4], tri[5]];
        }
        return tri;
      });
      const flippedTopGeom = buildNonIndexedGeometry(flippedTopBoxTris);
      const flippedRes = analyzePrintability(flippedTopGeom);
      assert.equal(flippedRes.isWatertight, false, 'reversed-winding shared edges must not pass as watertight');
      assert.equal(flippedRes.openEdgeCount, 4);
      flippedTopGeom.dispose();

      // 4) Degenerate-only mesh (collinear triangles)
      const collinearOnly = buildNonIndexedGeometry([
        [0, 0, 0, 5, 5, 5, 10, 10, 10],
        [1, 0, 0, 2, 0, 0, 3, 0, 0],
      ]);
      const degenRes = analyzePrintability(collinearOnly);
      assert.equal(degenRes.totalTriangleCount, 0);
      assert.equal(degenRes.openEdgeCount, 0);
      assert.equal(degenRes.isWatertight, false);
      collinearOnly.dispose();

      // 5) Disconnected islands: 1 closed watertight box + 1 open-top box (missing 2 top tris)
      const openBoxTris = buildClosedBoxTriangles(30, 0, 0, 40, 10, 10).filter(
        (_tri, idx) => idx !== 2 && idx !== 3,
      );
      const mixedIslands = buildNonIndexedGeometry([
        ...buildClosedBoxTriangles(0, 0, 0, 10, 10, 10),
        ...openBoxTris,
      ]);
      const mixedRes = analyzePrintability(mixedIslands);
      assert.equal(mixedRes.isWatertight, false);
      assert.equal(mixedRes.openEdgeCount, 4);
      mixedIslands.dispose();
    });

    it('does not falsely report open edges on a closed watertight mesh containing sub-micron (< 0.0005 mm) tessellated triangles', () => {
      // Valid 15000x3 cylinder lithophane on widthMm = 10 (180,000 tris <= 450,000):
      // circumference step is 10 / 15000 = 0.00067 mm, so diagonal Δx & Δy < 0.00048 mm,
      // causing adjacent column vertices to quantize to the same 0.001 mm vertex key while
      // triangles still have finite area > 1e-12.
      const fineGrid = buildPatternGrid(15000, 3);
      const fineCylinderStl = generateCurvedLithophaneStl(fineGrid, 15000, 3, {
        shape: 'cylinder',
        widthMm: 10,
        minThicknessMm: 0.8,
        maxThicknessMm: 2.2,
        invert: true,
        borderMm: 0,
        arcDegrees: 120,
      });
      const parsed = parseAndCenterStl(fineCylinderStl);
      const result = analyzePrintability(parsed.geometry);
      assert.equal(
        result.openEdgeCount,
        0,
        `Closed watertight cylinder lithophane must report 0 open edges, got ${result.openEdgeCount}`,
      );
      assert.equal(result.isWatertight, true);
      parsed.geometry.dispose();
    });
  });

  describe('4. Full Customizer Parser & Updater (scadParams.ts)', () => {
    it('preserves // and /* inside double-quoted strings without misparsing as comments and ignores fake assignments inside comments/strings', () => {
      const scad = [
        'endpoint = "http://localhost:8080/api/*v1*/"; // service URL',
        'escaped = "say \\"hi\\" \\\\ // not-a-comment"; // greeting',
        '/* fake_bool = true;',
        '   fake_num = 99; */',
        '// commented_bool = false;',
        'multi = "line1',
        'fake_in_str = true;',
        'line3";',
        'active = true; // toggle flag',
        'cube(10);',
      ].join('\n');

      const params = extractCustomizerParams(scad);
      assert.deepEqual(
        params.map((p) => p.name),
        ['endpoint', 'escaped', 'active'],
      );

      const endpoint = findParam(params, 'endpoint');
      assert.equal(endpoint.kind, 'string');
      assert.equal(endpoint.value, 'http://localhost:8080/api/*v1*/');
      assert.equal(endpoint.comment, 'service URL');

      const escaped = findParam(params, 'escaped');
      assert.equal(escaped.kind, 'string');
      assert.equal(escaped.value, 'say "hi" \\ // not-a-comment');
      assert.equal(escaped.comment, 'greeting');

      const updated = updateCustomizerParam(
        scad,
        'endpoint',
        'https://3dprintsmith.example/a"b\\c//d',
      );
      const reparsed = findParam(extractCustomizerParams(updated), 'endpoint');
      assert.equal(reparsed.value, 'https://3dprintsmith.example/a"b\\c//d');
      assert.equal(reparsed.comment, 'service URL');
    });

    it('handles enum edge cases (spaces, quoted colons, duplicate options, empty // [], single-option // [one]) and numeric enum round-trips', () => {
      const scad = [
        'aspect = "16:9"; // ["16:9":Widescreen, "4:3":Standard, "16:9":Duplicate]',
        'finish = "matte black"; // [matte black, glossy white, satin_gray]',
        'empty_brackets = "plain"; // []',
        'single_bracket = "solo"; // [solo]',
        'nozzle = 0.4; // [0.25:Ultra Fine, 0.4:Standard, 0.6:Draft, 0.4:Dup]',
      ].join('\n');

      const params = extractCustomizerParams(scad);
      const aspect = findParam(params, 'aspect');
      assert.equal(aspect.kind, 'enum');
      if (aspect.kind === 'enum') {
        assert.deepEqual(aspect.options, [
          { value: '16:9', label: 'Widescreen' },
          { value: '4:3', label: 'Standard' },
        ]);
      }

      const finish = findParam(params, 'finish');
      assert.equal(finish.kind, 'enum');
      if (finish.kind === 'enum') {
        assert.deepEqual(
          finish.options.map((o) => o.value),
          ['matte black', 'glossy white', 'satin_gray'],
        );
      }

      assert.equal(findParam(params, 'empty_brackets').kind, 'string');
      assert.equal(findParam(params, 'single_bracket').kind, 'string');

      const nozzle = findParam(params, 'nozzle');
      assert.equal(nozzle.kind, 'enum');
      const updatedViaCustomizer = updateCustomizerParam(scad, 'nozzle', 0.25);
      assert.ok(updatedViaCustomizer.includes('nozzle = 0.25; // [0.25:Ultra Fine'));
      const updatedViaLegacy = updateScadParameter(updatedViaCustomizer, 'nozzle', 0.6);
      assert.ok(updatedViaLegacy.includes('nozzle = 0.6; // [0.25:Ultra Fine'));
    });

    it('sanitizes CR/LF and lone UTF-16 surrogates on string parameter updates so scadCode stays valid UTF-16', () => {
      const baseStrScad = 'label = "init";\ncube(10);\n';
      const withControlsAndSurrogates = updateCustomizerParam(
        baseStrScad,
        'label',
        'A\r\nB\u0000\ud800C\udfffD',
      );
      let idx = 0;
      while (idx < withControlsAndSurrogates.length) {
        const code = withControlsAndSurrogates.charCodeAt(idx);
        const isHigh = code >= 0xd800 && code <= 0xdbff;
        const isLow = code >= 0xdc00 && code <= 0xdfff;
        if (isHigh) {
          const next =
            idx + 1 < withControlsAndSurrogates.length
              ? withControlsAndSurrogates.charCodeAt(idx + 1)
              : 0;
          assert.ok(
            next >= 0xdc00 && next <= 0xdfff,
            `updateCustomizerParam emitted lone high surrogate 0x${code.toString(16)}`,
          );
          idx += 2;
          continue;
        }
        assert.equal(
          isLow,
          false,
          `updateCustomizerParam emitted lone low surrogate 0x${code.toString(16)}`,
        );
        idx += 1;
      }
      assert.equal(findParam(extractCustomizerParams(withControlsAndSurrogates), 'label').value, 'ABCD');
    });

    it('preserves OpenSCAD \\t and \\n string escapes idempotently when round-tripping extracted values through updateCustomizerParam', () => {
      const escapedTabScad = 'caption = "col1\\tcol2";\ncube(10);\n';
      const extractedCaption = findParam(extractCustomizerParams(escapedTabScad), 'caption');
      assert.equal(typeof extractedCaption.value, 'string');
      const roundTrippedCaptionScad = updateCustomizerParam(
        escapedTabScad,
        'caption',
        extractedCaption.value,
      );
      assert.equal(
        roundTrippedCaptionScad,
        escapedTabScad,
        'Updating a string param with its own extracted value must not corrupt \\t into \\\\t',
      );
    });

    it('clamps auto-derived slider [min, max] bounds and small numeric enum values so every extracted option is accepted by updateCustomizerParam', () => {
      const largeParamScad = 'span = 500000000;\ncube(10);\n';
      const spanParam = findParam(extractCustomizerParams(largeParamScad), 'span');
      assert.equal(spanParam.kind, 'number');
      if (spanParam.kind === 'number') {
        assert.doesNotThrow(
          () => updateCustomizerParam(largeParamScad, 'span', spanParam.max),
          `Derived slider max (${spanParam.max}) must not exceed updateCustomizerParam limit`,
        );
        assert.doesNotThrow(
          () => updateCustomizerParam(largeParamScad, 'span', spanParam.min),
          `Derived slider min (${spanParam.min}) must not exceed updateCustomizerParam limit`,
        );
      }

      const tinyEnumScad = 'tol = 0.001; // [0.0000005:SubMicron, 0.001:Micron]\ncube(10);\n';
      const tolParam = findParam(extractCustomizerParams(tinyEnumScad), 'tol');
      assert.equal(tolParam.kind, 'enum');
      if (tolParam.kind === 'enum') {
        assert.doesNotThrow(
          () => updateCustomizerParam(tinyEnumScad, 'tol', tolParam.options[0].value),
          'Extracted numeric enum option must not throw in updateCustomizerParam',
        );
      }
    });
  });

  describe('5. Extended 3D OpenSCAD Transforms + Real WASM & Fonts (scadTransforms.ts)', () => {
    it('rotates tilted, vertical, inverted, already-flat, and near-antiparallel normals accurately onto (0, 0, -1) in real OpenSCAD WASM', async () => {
      const baseCode = 'cube([20, 12, 6]);';

      // Already flat (0, 0, -1) and near-flat within epsilon -> unchanged
      assert.equal(applyScadLayFlat(baseCode, { x: 0, y: 0, z: -1 }), baseCode);
      assert.equal(applyScadLayFlat(baseCode, { x: 0.0005, y: 0, z: -1 }), baseCode);

      // Inverted (0, 0, +1) -> 180 deg flip
      const flipped = applyScadLayFlat(baseCode, { x: 0, y: 0, z: 1 });
      const flippedStl = await compileNonEmptyStlBuffer(flipped, false);
      const flippedMeta = validateCadBuffer(Buffer.from(flippedStl), 'stl');
      assertNear(flippedMeta.sizeX, 20, 1e-2, 'inverted sizeX');
      assertNear(flippedMeta.sizeZ, 6, 1e-2, 'inverted sizeZ');

      // Vertical (+X) face laid flat -> X (20) and Z (6) swap!
      const verticalLaid = applyScadLayFlat(baseCode, { x: 1, y: 0, z: 0 });
      const verticalStl = await compileNonEmptyStlBuffer(verticalLaid, false);
      const verticalMeta = validateCadBuffer(Buffer.from(verticalStl), 'stl');
      assertNear(verticalMeta.sizeX, 6, 1e-2, 'vertical laid sizeX');
      assertNear(verticalMeta.sizeY, 12, 1e-2, 'vertical laid sizeY');
      assertNear(verticalMeta.sizeZ, 20, 1e-2, 'vertical laid sizeZ');

      // Near-antiparallel normal just outside PARALLEL_DOT_EPSILON (dot = -0.999998)
      const nearAnti = applyScadLayFlat(baseCode, { x: 0.002, y: -0.001, z: 0.9999975 });
      const nearAntiStl = await compileNonEmptyStlBuffer(nearAnti, false);
      const nearAntiParsed = parseAndCenterStl(nearAntiStl);
      assert.equal(analyzePrintability(nearAntiParsed.geometry).isWatertight, true);
      nearAntiParsed.geometry.dispose();
    });

    it('handles DropToBed on 0, -0.00001, +-1e7, ResizeToMm locked/unlocked/sub-precision, and DrillHole outside or larger than model', async () => {
      const code = 'translate([0, 0, 14.5]) cube([20, 10, 8]);';
      assert.equal(applyScadDropToBed(code, 0), code);
      assert.equal(applyScadDropToBed(code, -0.00001), code);
      assert.equal(applyScadDropToBed(code, 0.00004), code);

      const largePos = applyScadDropToBed(code, 1e7);
      const largeNeg = applyScadDropToBed(code, -1e7);
      assert.ok(largePos.includes('translate([0, 0, -10000000])'));
      assert.ok(largeNeg.includes('translate([0, 0, 10000000])'));

      const dropped = applyScadDropToBed(code, 14.5);
      const droppedStl = await compileNonEmptyStlBuffer(dropped, false);
      assertNear(validateCadBuffer(Buffer.from(droppedStl), 'stl').bboxMinZ, 0, 1e-4, 'dropped minZ');

      // ResizeToMm locked vs unlocked + sub-precision scale factor rejection
      const resizedLocked = applyScadResizeToMm(
        'cube([20, 10, 5]);',
        { x: 20, y: 10, z: 5 },
        { x: null, y: 30, z: null },
        true,
      );
      const lockedMeta = validateCadBuffer(
        Buffer.from(await compileNonEmptyStlBuffer(resizedLocked, false)),
        'stl',
      );
      assertNear(lockedMeta.sizeX, 60, 1e-2, 'locked X');
      assertNear(lockedMeta.sizeY, 30, 1e-2, 'locked Y');
      assertNear(lockedMeta.sizeZ, 15, 1e-2, 'locked Z');

      const resizedUnlocked = applyScadResizeToMm(
        'cube([20, 10, 5]);',
        { x: 20, y: 10, z: 5 },
        { x: 12, y: null, z: 25 },
        false,
      );
      const unlockedMeta = validateCadBuffer(
        Buffer.from(await compileNonEmptyStlBuffer(resizedUnlocked, false)),
        'stl',
      );
      assertNear(unlockedMeta.sizeX, 12, 1e-2, 'unlocked X');
      assertNear(unlockedMeta.sizeY, 10, 1e-2, 'unlocked Y unchanged');
      assertNear(unlockedMeta.sizeZ, 25, 1e-2, 'unlocked Z');

      assert.throws(() =>
        applyScadResizeToMm(
          'cube(10);',
          { x: 5000, y: 10, z: 10 },
          { x: 0.1, y: null, z: null },
          true,
        ),
      );
      assert.throws(() =>
        applyScadResizeToMm('cube(10);', { x: 0, y: 10, z: 10 }, { x: 20, y: null, z: null }, true),
      );
      assert.throws(() =>
        applyScadResizeToMm('cube(10);', { x: 10, y: 10, z: 10 }, { x: -5, y: null, z: null }, false),
      );

      // DrillHole outside model leaves model intact & watertight
      const outsideHole = applyScadDrillHole(
        'cube([20, 20, 10]);',
        { x: 80, y: 80, z: 5 },
        6,
        { minZ: 0, maxZ: 10 },
      );
      const outsideStl = await compileNonEmptyStlBuffer(outsideHole, false);
      const outsideParsed = parseAndCenterStl(outsideStl);
      assertNear(computeStlPrintStats(outsideParsed.geometry).volumeCm3, 4.0, 1e-3, 'outside hole volume');
      assert.equal(analyzePrintability(outsideParsed.geometry).isWatertight, true);
      outsideParsed.geometry.dispose();

      // DrillHole with diameter > model emits valid OpenSCAD syntax (empty top-level object, no parser error)
      const hugeHole = applyScadDrillHole(
        'cube([10, 10, 10]);',
        { x: 5, y: 5, z: 5 },
        40,
        { minZ: 0, maxZ: 10 },
      );
      const hugeOutcome = await compileScadToBinaryStl(hugeHole, false);
      assert.equal(/parser error|syntax error/i.test(hugeOutcome.stderr), false);
      assert.ok(/empty/i.test(hugeOutcome.stderr), 'oversized through-hole leaves empty solid cleanly');

      // DrillHole with minZ >= maxZ rejects
      assert.throws(() =>
        applyScadDrillHole('cube(10);', { x: 5, y: 5, z: 5 }, 4, { minZ: 12, maxZ: 5 }),
      );
    });

    it('compiles TextStamp with quotes, backslashes, accented Unicode, and through-plate depth >= modelHeight via real OpenSCAD WASM + addFonts', async () => {
      const thinPlate = [
        'plate_w = 60; // [20:100]',
        'tag = "v1"; // [v1, v2]',
        'cube([plate_w, 24, 2]);',
      ].join('\n');

      // Emboss with quotes, backslashes, and accented Latin Unicode
      const embossed = applyScadTextStamp(
        thinPlate,
        'Café "A\\B"',
        'emboss',
        5,
        1.4,
        { x: 30, y: 12 },
        2,
      );
      assert.equal(extractCustomizerParams(embossed).length, 2, 'hoisted Customizer params preserved');
      const embossStl = await compileNonEmptyStlBuffer(embossed, true);
      const embossMeta = validateCadBuffer(Buffer.from(embossStl), 'stl');
      assertNear(embossMeta.bboxMaxZ, 3.4, 1e-2, 'emboss height 2 + 1.4');
      const embossParsed = parseAndCenterStl(embossStl);
      assert.equal(analyzePrintability(embossParsed.geometry).isWatertight, true);
      embossParsed.geometry.dispose();

      // Deboss with depthMm (4 mm) >= modelHeight (2 mm) punches clean through-stencil letters
      const throughDeboss = applyScadTextStamp(
        thinPlate,
        'CUT',
        'deboss',
        8,
        4,
        { x: 30, y: 12 },
        2,
      );
      const debossStl = await compileNonEmptyStlBuffer(throughDeboss, true);
      const debossParsed = parseAndCenterStl(debossStl);
      const debossStats = computeStlPrintStats(debossParsed.geometry);
      assert.ok(debossStats.volumeCm3 < (60 * 24 * 2) / 1000, 'stencil cut reduces plate volume');
      assert.equal(analyzePrintability(debossParsed.geometry).isWatertight, true);
      debossParsed.geometry.dispose();
    });

    it('sanitizes lone UTF-16 surrogates in applyScadTextStamp labels while keeping valid astral characters intact', () => {
      const stamped = applyScadTextStamp(
        'cube([20, 20, 5]);',
        'Hi\ud800\udfff!',
        'emboss',
        6,
        1,
        { x: 10, y: 10 },
        5,
      );
      assert.equal(
        /[\ud800-\udfff]/.test(stamped),
        false,
        'applyScadTextStamp must not emit lone UTF-16 surrogates into scadCode',
      );
      assert.ok(stamped.includes('text("Hi!"'));
    });
  });

  describe('6. Line Diff Engine Edge Cases (lineDiff.ts)', () => {
    it('handles >2000 completely disjoint lines rapidly, <=2000 disjoint LCS, CR/CRLF/LF mixes, trailing newlines, and empty vs non-empty', () => {
      // > 2000 completely disjoint lines (greedy path)
      const oldDisjoint: string[] = [];
      const newDisjoint: string[] = [];
      let i = 0;
      while (i < 2200) {
        oldDisjoint.push(`old_line_${i};`);
        newDisjoint.push(`new_line_${i};`);
        i += 1;
      }
      const t0 = performance.now();
      const hugeDisjoint = computeLineDiff(oldDisjoint.join('\n'), newDisjoint.join('\n'));
      const elapsedMs = performance.now() - t0;
      assert.ok(elapsedMs < 300, `2200x2200 disjoint diff took ${elapsedMs.toFixed(1)} ms`);
      assert.equal(hugeDisjoint.removedCount, 2200);
      assert.equal(hugeDisjoint.addedCount, 2200);
      assert.deepEqual(reconstructLines(hugeDisjoint.lines, 'old'), oldDisjoint);
      assert.deepEqual(reconstructLines(hugeDisjoint.lines, 'new'), newDisjoint);

      // <= 2000 completely disjoint lines (exact DP LCS path)
      const smallOld = ['alpha;', 'beta;', 'gamma;'];
      const smallNew = ['one;', 'two;'];
      const lcsDisjoint = computeLineDiff(smallOld.join('\n'), smallNew.join('\n'));
      assert.equal(lcsDisjoint.removedCount, 3);
      assert.equal(lcsDisjoint.addedCount, 2);
      assert.deepEqual(reconstructLines(lcsDisjoint.lines, 'old'), smallOld);
      assert.deepEqual(reconstructLines(lcsDisjoint.lines, 'new'), smallNew);

      // Trailing newline vs no trailing newline, standalone CR vs CRLF vs LF
      const trailingA = computeLineDiff('a = 1;\rb = 2;', 'a = 1;\r\nb = 2;\n');
      assert.equal(trailingA.addedCount, 0);
      assert.equal(trailingA.removedCount, 0);
      assert.equal(trailingA.lines.length, 2);

      // Empty vs single blank line "\n", and empty vs multi-line
      const emptyToBlank = computeLineDiff('', '\n');
      assert.equal(emptyToBlank.addedCount, 1);
      assert.equal(emptyToBlank.removedCount, 0);
      assert.equal(emptyToBlank.lines[0].text, '');
      assert.equal(emptyToBlank.lines[0].newLineNumber, 1);

      const nonEmptyToEmpty = computeLineDiff('cube(5);\nsphere(3);\n', '');
      assert.equal(nonEmptyToEmpty.removedCount, 2);
      assert.equal(nonEmptyToEmpty.addedCount, 0);
      assert.deepEqual(reconstructLines(nonEmptyToEmpty.lines, 'old'), ['cube(5);', 'sphere(3);']);
      assert.deepEqual(reconstructLines(nonEmptyToEmpty.lines, 'new'), []);
    });
  });

  describe('7. OpenScadRenderer Cancellation & Worker Lifecycle (openScadRenderer.ts)', () => {
    it('aborts in-flight asset fetches and active+queued worker compiles on cancelRender() without poisoning the next render()', async () => {
      const globalRecord = globalThis as Record<string, unknown>;
      const origWorker = globalRecord.Worker;
      const origFetch = globalThis.fetch;

      const createdWorkers: MockWorker[] = [];
      let abortedFetchCount = 0;

      class MockWorker {
        onmessage: ((event: MessageEvent<RenderWorkerResponse>) => void) | null = null;
        onerror: ((event: ErrorEvent) => void) | null = null;
        terminated = false;
        lastRequest: RenderWorkerRequest | null = null;

        constructor() {
          createdWorkers.push(this);
        }

        postMessage(request: RenderWorkerRequest): void {
          this.lastRequest = request;
        }

        terminate(): void {
          this.terminated = true;
        }
      }

      globalRecord.Worker = MockWorker;
      globalThis.fetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input.toString();
        return new Promise<Response>((resolve, reject) => {
          const signal = init === undefined ? undefined : init.signal;
          if (signal !== undefined && signal !== null) {
            if (signal.aborted) {
              abortedFetchCount += 1;
              reject(new DOMException('Aborted', 'AbortError'));
              return;
            }
            signal.addEventListener('abort', () => {
              abortedFetchCount += 1;
              reject(new DOMException('Aborted', 'AbortError'));
            });
          }
          if (url.endsWith('/api/images/2')) {
            resolve(new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 }));
          }
          // /api/images/1 intentionally hangs until aborted by cancelRender()
        });
      }) as typeof fetch;

      const renderer = new OpenScadRenderer();
      try {
        // 1) Cancel while fetchAssets is still in-flight (`img_1.png`) AND a second render is queued
        const fetchPendingPromise = renderer.render('surface(file = "img_1.png");');
        const queuedBehindFetchPromise = renderer.render('cube(20);');
        renderer.cancelRender();
        await assert.rejects(fetchPendingPromise, (err: unknown) => err instanceof RenderCancelledError);
        await assert.rejects(
          queuedBehindFetchPromise,
          (err: unknown) => err instanceof RenderCancelledError,
        );
        assert.equal(abortedFetchCount, 1, 'cancelRender must abort in-flight asset fetch');
        assert.equal(createdWorkers.length, 0, 'no worker spawned before assets resolve');

        // 2) Cancel while worker compile is active
        const activeWorkerPromise = renderer.render('cube(10);');
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        assert.equal(createdWorkers.length, 1);
        const firstWorker = createdWorkers[0];
        assert.equal(firstWorker.terminated, false);

        renderer.cancelRender();
        await assert.rejects(activeWorkerPromise, (err: unknown) => err instanceof RenderCancelledError);
        assert.equal(firstWorker.terminated, true, 'cancelRender must terminate active worker');

        // 3) Subsequent render() must spawn a fresh worker and resolve cleanly
        const recoveryPromise = renderer.render('surface(file = "img_2.png");');
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 20);
        });
        assert.equal(createdWorkers.length, 2, 'recovery render must spawn a fresh worker');
        const secondWorker = createdWorkers[1];
        assert.ok(secondWorker.lastRequest !== null);
        assert.equal(secondWorker.lastRequest.assets.length, 1);
        assert.equal(secondWorker.lastRequest.assets[0].filename, 'img_2.png');

        const validStl = new ArrayBuffer(STL_HEADER_BYTES + STL_TRIANGLE_BYTES);
        new DataView(validStl).setUint32(80, 1, true);
        assert.ok(secondWorker.onmessage !== null);
        secondWorker.onmessage({
          data: {
            requestId: secondWorker.lastRequest.requestId,
            ok: true,
            stl: validStl,
            log: 'compiled ok',
          },
        } as MessageEvent<RenderWorkerResponse>);

        const recovered = await recoveryPromise;
        assert.equal(recovered.stl.byteLength, STL_HEADER_BYTES + STL_TRIANGLE_BYTES);
        assert.equal(recovered.log, 'compiled ok');

        // Idempotent cancelRender when idle and after dispose
        renderer.cancelRender();
        renderer.dispose();
        renderer.cancelRender();
      } finally {
        renderer.dispose();
        globalThis.fetch = origFetch;
        if (origWorker === undefined) {
          delete globalRecord.Worker;
        } else {
          globalRecord.Worker = origWorker;
        }
      }
    });
  });
});
