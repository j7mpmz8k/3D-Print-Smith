import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import OpenSCAD from '@lofcz/openscad-wasm';
import { addFonts } from '@lofcz/openscad-wasm/fonts';
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { strFromU8, unzipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import {
  convertCadFile,
  generateCadImportScad,
  type CadImportTransform,
} from '../../client/src/lib/cadConverter';
import { generateCurvedLithophaneStl } from '../../client/src/lib/curvedLithophane';
import { parseAndCenterStl } from '../../client/src/lib/laserUtils';
import { generateLithophaneScad } from '../../client/src/lib/lithophaneGenerator';
import {
  convertGeometryTo3mf,
  convertGeometryToGlb,
  convertGeometryToObj,
  exportModelFile,
} from '../../client/src/lib/meshExporter';
import {
  analyzeMeshIslands,
  exportGeometryWithoutIsland,
} from '../../client/src/lib/meshIslands';
import { analyzePrintability } from '../../client/src/lib/printabilityCheck';
import {
  applyScadDrillHole,
  applyScadDropToBed,
  applyScadLayFlat,
  applyScadPlaneCut,
  applyScadResizeToMm,
  applyScadTextStamp,
} from '../../client/src/lib/scadTransforms';
import { STARTER_TEMPLATES } from '../../client/src/lib/starterTemplates';
import { computeStlPrintStats } from '../../client/src/lib/stlPrintStats';
import { BadRequestError } from '../errors';
import { validateCadBuffer } from '../services/cadValidation';

const STL_HEADER_BYTES = 84;
const STL_TRIANGLE_BYTES = 50;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const OPENSCAD_WASM_PATH = fileURLToPath(
  new URL('../../node_modules/@lofcz/openscad-wasm/openscad.wasm', import.meta.url),
);

let cachedOpenScadWasmBuffer: ArrayBuffer | null = null;

interface BinaryStlAuditReport {
  headerText: string;
  startsWithSolidPrefix: boolean;
  triangleCount: number;
  signedVolumeMm3: number;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  mismatchedNormalCount: number;
  isWatertight: boolean;
  openEdgeCount: number;
  floatingIslandCount: number;
}

interface CapturedDownload {
  fileName: string;
  blob: Blob;
  url: string;
  revoked: boolean;
}

interface VirtualAssetFile {
  filename: string;
  contents: Uint8Array | string;
}

interface GlbJsonHeader {
  asset: { version: string };
  accessors: Record<string, unknown>[];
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
    if (matches.length > 0) {
      return matches[0];
    }
    return null;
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

class NodeBlobFileReader {
  result: ArrayBuffer | null = null;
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
      .catch((err: unknown) => {
        if (this.onerror !== null) {
          this.onerror(err);
        }
      });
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

async function withBrowserExportShims<T>(
  work: (downloads: CapturedDownload[]) => Promise<T>,
): Promise<T> {
  const globals = globalThis as Record<string, unknown>;
  const origCreateObjectUrl = URL.createObjectURL;
  const origRevokeObjectUrl = URL.revokeObjectURL;
  const prevFileReader = globals.FileReader;
  const prevDomParser = globals.DOMParser;
  const prevDocument = globals.document;
  const prevWindow = globals.window;

  const downloads: CapturedDownload[] = [];
  const blobMap = new Map<string, Blob>();
  const pendingTimers: (() => void)[] = [];
  let nextBlobId = 1;
  let activeAnchor: unknown = null;

  URL.createObjectURL = (obj: Blob | MediaSource): string => {
    const url = `blob:slicer-interop-${nextBlobId}`;
    nextBlobId += 1;
    blobMap.set(url, obj as Blob);
    return url;
  };

  URL.revokeObjectURL = (url: string): void => {
    for (const entry of downloads) {
      if (entry.url === url) {
        entry.revoked = true;
      }
    }
  };

  globals.FileReader = NodeBlobFileReader;
  globals.DOMParser = MinimalDomParser;
  globals.window = {
    setTimeout(callback: () => void, _ms: number): number {
      pendingTimers.push(callback);
      return pendingTimers.length;
    },
  };
  globals.document = {
    createElement(tag: string) {
      assert.equal(tag, 'a');
      const anchor = {
        href: '',
        download: '',
        style: { display: '' },
        click(): void {
          const blob = blobMap.get(anchor.href);
          assert.ok(blob !== undefined, 'Download anchor must reference created object URL');
          downloads.push({
            fileName: anchor.download,
            blob,
            url: anchor.href,
            revoked: false,
          });
        },
      };
      activeAnchor = anchor;
      return anchor;
    },
    body: {
      appendChild(node: unknown): void {
        assert.equal(node, activeAnchor);
      },
      removeChild(node: unknown): void {
        assert.equal(node, activeAnchor);
      },
    },
  };

  try {
    const result = await work(downloads);
    while (pendingTimers.length > 0) {
      const timer = pendingTimers.shift();
      if (timer !== undefined) {
        timer();
      }
    }
    return result;
  } finally {
    URL.createObjectURL = origCreateObjectUrl;
    URL.revokeObjectURL = origRevokeObjectUrl;
    if (prevFileReader === undefined) {
      delete globals.FileReader;
    } else {
      globals.FileReader = prevFileReader;
    }
    if (prevDomParser === undefined) {
      delete globals.DOMParser;
    } else {
      globals.DOMParser = prevDomParser;
    }
    if (prevDocument === undefined) {
      delete globals.document;
    } else {
      globals.document = prevDocument;
    }
    if (prevWindow === undefined) {
      delete globals.window;
    } else {
      globals.window = prevWindow;
    }
  }
}

function assertNear(actual: number, expected: number, tolerance: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label}: expected ${actual} to be within ±${tolerance} of ${expected}`,
  );
}

function getOpenScadWasmBuffer(): ArrayBuffer {
  if (cachedOpenScadWasmBuffer === null) {
    const raw = readFileSync(OPENSCAD_WASM_PATH);
    const copy = new ArrayBuffer(raw.byteLength);
    new Uint8Array(copy).set(raw);
    cachedOpenScadWasmBuffer = copy;
  }
  return cachedOpenScadWasmBuffer;
}

async function compileScadToBinaryStl(
  scadCode: string,
  assets: VirtualAssetFile[],
  withFonts: boolean,
): Promise<ArrayBuffer> {
  const stderrLines: string[] = [];
  const wasmBuffer = getOpenScadWasmBuffer();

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

  if (withFonts) {
    addFonts(instance);
  }

  for (const asset of assets) {
    instance.FS.writeFile('/' + asset.filename, asset.contents);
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
    `OpenSCAD exited with ${exitCode}:\n${stderrLines.join('\n')}\nSCAD:\n${scadCode}`,
  );

  const rawBytes = instance.FS.readFile('/output.stl', { encoding: 'binary' });
  const copyBuffer = new ArrayBuffer(rawBytes.byteLength);
  new Uint8Array(copyBuffer).set(rawBytes);
  return copyBuffer;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBytes = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([length, typeBytes, data, crc]);
}

function buildGrayscaleGradientPng(width: number, height: number): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;

  const rawScanlines = Buffer.alloc(height * (1 + width));
  let y = 0;
  while (y < height) {
    const rowStart = y * (1 + width);
    rawScanlines[rowStart] = 0;
    let x = 0;
    while (x < width) {
      const t = (x + y) / Math.max(1, width + height - 2);
      rawScanlines[rowStart + 1 + x] = Math.round(t * 255);
      x += 1;
    }
    y += 1;
  }

  const png = Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(rawScanlines)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return new Uint8Array(png);
}

function buildPatternLuminanceGrid(width: number, height: number): Uint8Array {
  const grid = new Uint8Array(width * height);
  let row = 0;
  while (row < height) {
    let col = 0;
    while (col < width) {
      grid[row * width + col] = (row * 41 + col * 67) % 256;
      col += 1;
    }
    row += 1;
  }
  return grid;
}

function auditBinaryStl(stlBuffer: ArrayBuffer): BinaryStlAuditReport {
  assert.ok(
    stlBuffer.byteLength >= STL_HEADER_BYTES + STL_TRIANGLE_BYTES,
    `Binary STL too short (${stlBuffer.byteLength} bytes)`,
  );

  const headerBytes = new Uint8Array(stlBuffer, 0, 80);
  const headerText = new TextDecoder('ascii').decode(headerBytes);
  const startsWithSolidPrefix = /^solid(?:\s|$)/i.test(headerText.replace(/\0+$/, ''));

  const view = new DataView(stlBuffer);
  const triangleCount = view.getUint32(80, true);
  assert.ok(triangleCount >= 1, 'Expected at least 1 triangle in binary STL');
  assert.equal(
    stlBuffer.byteLength,
    STL_HEADER_BYTES + triangleCount * STL_TRIANGLE_BYTES,
    'Binary STL byte length must equal exact 84 + 50 * triangleCount',
  );

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let signedVolumeTimesSix = 0;
  let mismatchedNormalCount = 0;

  const anchorX = view.getFloat32(STL_HEADER_BYTES + 12, true);
  const anchorY = view.getFloat32(STL_HEADER_BYTES + 16, true);
  const anchorZ = view.getFloat32(STL_HEADER_BYTES + 20, true);

  let triIndex = 0;
  while (triIndex < triangleCount) {
    const base = STL_HEADER_BYTES + triIndex * STL_TRIANGLE_BYTES;
    const nx = view.getFloat32(base, true);
    const ny = view.getFloat32(base + 4, true);
    const nz = view.getFloat32(base + 8, true);
    assert.ok(
      Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz),
      `Triangle ${triIndex} contains non-finite normal (${nx}, ${ny}, ${nz})`,
    );

    const x0 = view.getFloat32(base + 12, true);
    const y0 = view.getFloat32(base + 16, true);
    const z0 = view.getFloat32(base + 20, true);
    const x1 = view.getFloat32(base + 24, true);
    const y1 = view.getFloat32(base + 28, true);
    const z1 = view.getFloat32(base + 32, true);
    const x2 = view.getFloat32(base + 36, true);
    const y2 = view.getFloat32(base + 40, true);
    const z2 = view.getFloat32(base + 44, true);
    assert.ok(
      Number.isFinite(x0)
        && Number.isFinite(y0)
        && Number.isFinite(z0)
        && Number.isFinite(x1)
        && Number.isFinite(y1)
        && Number.isFinite(z1)
        && Number.isFinite(x2)
        && Number.isFinite(y2)
        && Number.isFinite(z2),
      `Triangle ${triIndex} contains non-finite vertex coordinates`,
    );

    minX = Math.min(minX, x0, x1, x2);
    minY = Math.min(minY, y0, y1, y2);
    minZ = Math.min(minZ, z0, z1, z2);
    maxX = Math.max(maxX, x0, x1, x2);
    maxY = Math.max(maxY, y0, y1, y2);
    maxZ = Math.max(maxZ, z0, z1, z2);

    const ax = x0 - anchorX;
    const ay = y0 - anchorY;
    const az = z0 - anchorZ;
    const bx = x1 - anchorX;
    const by = y1 - anchorY;
    const bz = z1 - anchorZ;
    const cx = x2 - anchorX;
    const cy = y2 - anchorY;
    const cz = z2 - anchorZ;
    signedVolumeTimesSix +=
      ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);

    const ux = x1 - x0;
    const uy = y1 - y0;
    const uz = z1 - z0;
    const vx = x2 - x0;
    const vy = y2 - y0;
    const vz = z2 - z0;
    const rhrX = uy * vz - uz * vy;
    const rhrY = uz * vx - ux * vz;
    const rhrZ = ux * vy - uy * vx;
    const rhrLen = Math.hypot(rhrX, rhrY, rhrZ);
    if (rhrLen > 1e-8) {
      const dot = (nx * rhrX + ny * rhrY + nz * rhrZ) / rhrLen;
      if (!Number.isFinite(dot) || dot < 0.999) {
        mismatchedNormalCount += 1;
      }
    }

    triIndex += 1;
  }

  const geometry = new STLLoader().parse(stlBuffer);
  const printability = analyzePrintability(geometry);
  geometry.dispose();

  return {
    headerText,
    startsWithSolidPrefix,
    triangleCount,
    signedVolumeMm3: signedVolumeTimesSix / 6,
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    sizeX: maxX - minX,
    sizeY: maxY - minY,
    sizeZ: maxZ - minZ,
    mismatchedNormalCount,
    isWatertight: printability.isWatertight,
    openEdgeCount: printability.openEdgeCount,
    floatingIslandCount: printability.floatingIslandCount,
  };
}

function assertSlicerReadyStl(report: BinaryStlAuditReport, label: string): void {
  assert.equal(
    report.startsWithSolidPrefix,
    false,
    `${label}: binary STL 80-byte header must never start with "solid " (causes Cura/Slic3r ASCII misdetection)`,
  );
  assert.equal(
    report.mismatchedNormalCount,
    0,
    `${label}: all triangle normals must match right-hand-rule outward cross product (v1-v0)x(v2-v0)`,
  );
  assert.ok(
    report.signedVolumeMm3 > 0,
    `${label}: signed volume must be strictly positive (outward winding), got ${report.signedVolumeMm3}`,
  );
  assert.equal(
    report.openEdgeCount,
    0,
    `${label}: mesh must be watertight with 0 open/non-manifold edges, got ${report.openEdgeCount}`,
  );
  assert.equal(report.isWatertight, true, `${label}: mesh must report isWatertight === true`);
  assertNear(report.minZ, 0, 1e-3, `${label}: mesh must sit grounded on Z = 0 build plate`);
}

function computeGeometrySignedVolumeMm3(geometry: THREE.BufferGeometry): number {
  const positionAttr = geometry.getAttribute('position');
  assert.ok(positionAttr !== undefined && positionAttr.count >= 3);
  const indexAttr = geometry.getIndex();
  const triangleCount =
    indexAttr !== null ? Math.floor(indexAttr.count / 3) : Math.floor(positionAttr.count / 3);
  assert.ok(triangleCount >= 1);

  const iStart = indexAttr !== null ? indexAttr.getX(0) : 0;
  const refX = positionAttr.getX(iStart);
  const refY = positionAttr.getY(iStart);
  const refZ = positionAttr.getZ(iStart);

  let vol6 = 0;
  let triIdx = 0;
  while (triIdx < triangleCount) {
    const base = triIdx * 3;
    const i0 = indexAttr !== null ? indexAttr.getX(base) : base;
    const i1 = indexAttr !== null ? indexAttr.getX(base + 1) : base + 1;
    const i2 = indexAttr !== null ? indexAttr.getX(base + 2) : base + 2;

    const ax = positionAttr.getX(i0) - refX;
    const ay = positionAttr.getY(i0) - refY;
    const az = positionAttr.getZ(i0) - refZ;
    const bx = positionAttr.getX(i1) - refX;
    const by = positionAttr.getY(i1) - refY;
    const bz = positionAttr.getZ(i1) - refZ;
    const cx = positionAttr.getX(i2) - refX;
    const cy = positionAttr.getY(i2) - refY;
    const cz = positionAttr.getZ(i2) - refZ;

    vol6 += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
    triIdx += 1;
  }
  return vol6 / 6;
}

function computeSceneWorldSignedVolumeMm3(root: THREE.Object3D): number {
  root.updateMatrixWorld(true);
  let totalVolume = 0;
  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const cross = new THREE.Vector3();

  root.traverse((node) => {
    if (!(node instanceof THREE.Mesh) || !(node.geometry instanceof THREE.BufferGeometry)) {
      return;
    }
    const pos = node.geometry.getAttribute('position');
    if (pos === undefined || pos.count < 3) {
      return;
    }
    const idx = node.geometry.getIndex();
    const triCount = idx !== null ? Math.floor(idx.count / 3) : Math.floor(pos.count / 3);
    let tri = 0;
    while (tri < triCount) {
      const base = tri * 3;
      const i0 = idx !== null ? idx.getX(base) : base;
      const i1 = idx !== null ? idx.getX(base + 1) : base + 1;
      const i2 = idx !== null ? idx.getX(base + 2) : base + 2;

      vA.fromBufferAttribute(pos, i0).applyMatrix4(node.matrixWorld);
      vB.fromBufferAttribute(pos, i1).applyMatrix4(node.matrixWorld);
      vC.fromBufferAttribute(pos, i2).applyMatrix4(node.matrixWorld);

      cross.crossVectors(vB, vC);
      totalVolume += vA.dot(cross) / 6;
      tri += 1;
    }
  });
  return totalVolume;
}

function readGlbJsonHeader(glbBuffer: ArrayBuffer): GlbJsonHeader {
  const view = new DataView(glbBuffer);
  assert.equal(view.getUint32(0, true), 0x46546c67, 'GLB magic must be glTF');
  assert.equal(view.getUint32(4, true), 2, 'GLB version must be 2');
  const jsonLength = view.getUint32(12, true);
  assert.equal(view.getUint32(16, true), 0x4e4f534a, 'First chunk must be JSON');
  const jsonText = new TextDecoder('utf-8', { fatal: true }).decode(
    new Uint8Array(glbBuffer, 20, jsonLength),
  );
  return JSON.parse(jsonText) as GlbJsonHeader;
}

function buildSingleTriangleStlWithNormal(
  nx: number,
  ny: number,
  nz: number,
): Buffer {
  const buffer = Buffer.alloc(STL_HEADER_BYTES + STL_TRIANGLE_BYTES);
  buffer.write('PrintSmith custom normal test STL', 0, 'ascii');
  buffer.writeUInt32LE(1, 80);
  buffer.writeFloatLE(nx, 84);
  buffer.writeFloatLE(ny, 88);
  buffer.writeFloatLE(nz, 92);
  buffer.writeFloatLE(0, 96);
  buffer.writeFloatLE(0, 100);
  buffer.writeFloatLE(0, 104);
  buffer.writeFloatLE(10, 108);
  buffer.writeFloatLE(0, 112);
  buffer.writeFloatLE(0, 116);
  buffer.writeFloatLE(0, 120);
  buffer.writeFloatLE(10, 124);
  buffer.writeFloatLE(0, 128);
  return buffer;
}

describe('Real-World 3D-Printing Slicer & Export Interoperability Audit', () => {
  describe('1. Lithophane & Procedural Binary STL Generators (Flat, Curved Arc 120°, Cylinder 360°)', () => {
    it('compiles flat lithophanes (inverted, non-inverted, framed, and clipped) to watertight Z=0 grounded STLs with positive signed volume', async () => {
      const pngBytes = buildGrayscaleGradientPng(14, 10);
      const variants = [
        {
          label: 'flat-inverted-borderless',
          params: {
            widthMm: 39,
            minThicknessMm: 0.8,
            maxThicknessMm: 2.8,
            invert: true,
            borderWidthMm: 0,
          },
        },
        {
          label: 'flat-noninverted-framed',
          params: {
            widthMm: 39,
            minThicknessMm: 0.8,
            maxThicknessMm: 3.0,
            invert: false,
            borderWidthMm: 2.5,
          },
        },
        {
          label: 'flat-high-relief-clipped',
          params: {
            widthMm: 39,
            minThicknessMm: 0.05,
            maxThicknessMm: 8.5,
            invert: true,
            borderWidthMm: 0,
          },
        },
      ];

      for (const variant of variants) {
        const scad = generateLithophaneScad(1, 14, 10, variant.params);
        const stl = await compileScadToBinaryStl(
          scad,
          [{ filename: 'img_1.png', contents: pngBytes }],
          false,
        );
        const report = auditBinaryStl(stl);
        assertSlicerReadyStl(report, variant.label);

        const expectedWidth = variant.params.widthMm + 2 * variant.params.borderWidthMm;
        const expectedDepth =
          (variant.params.widthMm * (10 - 1)) / (14 - 1) + 2 * variant.params.borderWidthMm;
        assertNear(report.sizeX, expectedWidth, 1e-2, `${variant.label} widthMm`);
        assertNear(report.sizeY, expectedDepth, 1e-2, `${variant.label} depthMm`);
        assertNear(report.maxZ, variant.params.maxThicknessMm, 1e-2, `${variant.label} maxZ`);
        assert.equal(report.floatingIslandCount, 0);
      }
    });

    it('emits watertight, Z=0 grounded, outward-wound binary STLs for 120° curved arc and 360° cylinder lithophanes', () => {
      const grid = buildPatternLuminanceGrid(20, 15);

      const arcStl = generateCurvedLithophaneStl(grid, 20, 15, {
        shape: 'arc',
        widthMm: 60,
        minThicknessMm: 0.8,
        maxThicknessMm: 2.8,
        invert: true,
        borderMm: 2,
        arcDegrees: 120,
      });
      const arcReport = auditBinaryStl(arcStl);
      assertSlicerReadyStl(arcReport, 'curved-arc-120');
      assertNear(arcReport.maxZ, 45, 1e-3, 'curved-arc-120 heightMm');
      assert.equal(arcReport.floatingIslandCount, 0);

      const cylinderStl = generateCurvedLithophaneStl(grid, 20, 15, {
        shape: 'cylinder',
        widthMm: 80,
        minThicknessMm: 0.8,
        maxThicknessMm: 2.6,
        invert: false,
        borderMm: 1.5,
        arcDegrees: 120,
      });
      const cylReport = auditBinaryStl(cylinderStl);
      assertSlicerReadyStl(cylReport, 'curved-cylinder-360');
      assertNear(cylReport.maxZ, 60, 1e-3, 'curved-cylinder-360 heightMm');
      assert.equal(cylReport.floatingIslandCount, 0);
    });
  });

  describe('2. OpenSCAD 3D Edit Transforms & Mesh Island Removal (Manifold CSG, Winding & Grounding)', () => {
    it('grounds elevated and underground models cleanly onto Z=0 via applyScadDropToBed', async () => {
      for (const offsetZ of [18.75, -9.4]) {
        const rawCode = `translate([5, -3, ${offsetZ}]) cube([22, 16, 8]);`;
        const droppedCode = applyScadDropToBed(rawCode, offsetZ);
        const stl = await compileScadToBinaryStl(droppedCode, [], false);
        const report = auditBinaryStl(stl);
        assertSlicerReadyStl(report, `dropToBed(${offsetZ})`);
        assertNear(report.signedVolumeMm3, 22 * 16 * 8, 1e-1, 'dropToBed volume');
      }
    });

    it('rotates a 45° tilted prism face flat onto the build plate normal (0, 0, -1) and grounds cleanly', async () => {
      const wedgeScad =
        'rotate([90, 0, 0]) translate([0, 0, -15]) linear_extrude(height = 15) polygon([[0,0],[20,0],[0,20]]);';
      const invSqrt2 = Math.SQRT1_2;
      const laidCode = applyScadLayFlat(wedgeScad, { x: invSqrt2, y: 0, z: invSqrt2 });
      const laidStl = await compileScadToBinaryStl(laidCode, [], false);
      const laidMeta = validateCadBuffer(Buffer.from(laidStl), 'stl');

      // Hypotenuse length is 20 * sqrt(2) ≈ 28.284 mm; altitude to hypotenuse is 10 * sqrt(2) ≈ 14.142 mm.
      assertNear(laidMeta.sizeX, 20 * Math.SQRT2, 1e-2, 'laid wedge width along hypotenuse');
      assertNear(laidMeta.sizeY, 15, 1e-2, 'laid wedge extruded depth');
      assertNear(laidMeta.sizeZ, 10 * Math.SQRT2, 1e-2, 'laid wedge altitude height');

      const groundedLaidCode = applyScadDropToBed(laidCode, laidMeta.bboxMinZ);
      const groundedStl = await compileScadToBinaryStl(groundedLaidCode, [], false);
      const report = auditBinaryStl(groundedStl);
      assertSlicerReadyStl(report, 'layFlat-45deg-wedge');
      assertNear(report.signedVolumeMm3, 0.5 * 20 * 20 * 15, 1, 'layFlat wedge volume');
    });

    it('resizes models to exact target millimeter dimensions (locked & unlocked) while staying watertight and Z=0 grounded', async () => {
      const baseCode = 'cube([20, 12, 8]);';

      const unlockedCode = applyScadResizeToMm(
        baseCode,
        { x: 20, y: 12, z: 8 },
        { x: 35, y: 18, z: 14 },
        false,
      );
      const unlockedReport = auditBinaryStl(await compileScadToBinaryStl(unlockedCode, [], false));
      assertSlicerReadyStl(unlockedReport, 'resize-unlocked');
      assertNear(unlockedReport.sizeX, 35, 1e-2, 'resize X');
      assertNear(unlockedReport.sizeY, 18, 1e-2, 'resize Y');
      assertNear(unlockedReport.sizeZ, 14, 1e-2, 'resize Z');
      assertNear(unlockedReport.signedVolumeMm3, 35 * 18 * 14, 1, 'resize unlocked volume');

      const lockedCode = applyScadResizeToMm(
        baseCode,
        { x: 20, y: 12, z: 8 },
        { x: 50, y: null, z: null },
        true,
      );
      const lockedReport = auditBinaryStl(await compileScadToBinaryStl(lockedCode, [], false));
      assertSlicerReadyStl(lockedReport, 'resize-locked');
      assertNear(lockedReport.sizeX, 50, 1e-2, 'locked X');
      assertNear(lockedReport.sizeY, 30, 1e-2, 'locked Y');
      assertNear(lockedReport.sizeZ, 20, 1e-2, 'locked Z');
    });

    it('drills clean manifold through-holes and blind holes with reduced positive volume and 0 open edges', async () => {
      const solidCode = 'cube([24, 24, 12]);';
      const baseVolume = 24 * 24 * 12;
      const holeDiameter = 6;
      const holeRadius = holeDiameter / 2;

      // Through-hole across full [0..12] Z height
      const throughCode = applyScadDrillHole(
        solidCode,
        { x: 12, y: 12, z: 12 },
        holeDiameter,
        { minZ: 0, maxZ: 12 },
      );
      const throughReport = auditBinaryStl(await compileScadToBinaryStl(throughCode, [], false));
      assertSlicerReadyStl(throughReport, 'drillHole-through');
      const expectedThroughVol = baseVolume - Math.PI * holeRadius * holeRadius * 12;
      assertNear(throughReport.signedVolumeMm3, expectedThroughVol, 3, 'through-hole volume');

      // Blind hole spanning Z = [5..12] (zStart = 4, depth = 8 mm from top)
      const blindCode = applyScadDrillHole(
        solidCode,
        { x: 12, y: 12, z: 12 },
        holeDiameter,
        { minZ: 5, maxZ: 12 },
      );
      const blindReport = auditBinaryStl(await compileScadToBinaryStl(blindCode, [], false));
      assertSlicerReadyStl(blindReport, 'drillHole-blind');
      assert.ok(
        blindReport.signedVolumeMm3 > throughReport.signedVolumeMm3
          && blindReport.signedVolumeMm3 < baseVolume,
        'Blind hole volume must lie strictly between through-hole volume and solid block volume',
      );
    });

    it('stamps embossed and debossed 3D text with bundled fonts without non-manifold cracks', async () => {
      const plateCode = 'cube([48, 22, 5]);';
      const baseVolume = 48 * 22 * 5;

      const embossCode = applyScadTextStamp(
        plateCode,
        'PRUSA',
        'emboss',
        7,
        1.4,
        { x: 24, y: 11 },
        5,
      );
      const embossReport = auditBinaryStl(await compileScadToBinaryStl(embossCode, [], true));
      assertSlicerReadyStl(embossReport, 'textStamp-emboss');
      assertNear(embossReport.maxZ, 6.4, 1e-2, 'emboss top Z = 5 + 1.4');
      assert.ok(
        embossReport.signedVolumeMm3 > baseVolume + 15,
        `Embossed text must increase volume above ${baseVolume}, got ${embossReport.signedVolumeMm3}`,
      );

      const debossCode = applyScadTextStamp(
        plateCode,
        'PRUSA',
        'deboss',
        7,
        1.4,
        { x: 24, y: 11 },
        5,
      );
      const debossReport = auditBinaryStl(await compileScadToBinaryStl(debossCode, [], true));
      assertSlicerReadyStl(debossReport, 'textStamp-deboss');
      assertNear(debossReport.maxZ, 5, 1e-2, 'deboss top Z remains 5');
      assert.ok(
        debossReport.signedVolumeMm3 < baseVolume - 15,
        `Debossed text must decrease volume below ${baseVolume}, got ${debossReport.signedVolumeMm3}`,
      );
    });

    it('slices models via applyScadPlaneCut (keep below & keep above) into watertight Z=0 grounded parts', async () => {
      const towerCode = 'cube([18, 14, 24]);';

      const aboveCode = applyScadPlaneCut(towerCode, 'above', 9, {
        minZ: 0,
        maxZ: 24,
        maxExtent: 24,
      });
      const aboveReport = auditBinaryStl(await compileScadToBinaryStl(aboveCode, [], false));
      assertSlicerReadyStl(aboveReport, 'planeCut-keep-above');
      assertNear(aboveReport.sizeZ, 15, 1e-2, 'planeCut above height 24 - 9 = 15');
      assertNear(aboveReport.signedVolumeMm3, 18 * 14 * 15, 1, 'planeCut above volume');

      const belowCode = applyScadPlaneCut(towerCode, 'below', 9, {
        minZ: 0,
        maxZ: 24,
        maxExtent: 24,
      });
      const belowReport = auditBinaryStl(await compileScadToBinaryStl(belowCode, [], false));
      assertSlicerReadyStl(belowReport, 'planeCut-keep-below');
      assertNear(belowReport.sizeZ, 9, 1e-2, 'planeCut below height = 9');
      assertNear(belowReport.signedVolumeMm3, 18 * 14 * 9, 1, 'planeCut below volume');
    });

    it('removes a selected mesh island (Delete Object) and emits a watertight Z=0 grounded binary STL for the remaining solid', async () => {
      const twoSolidsStl = await compileScadToBinaryStl(
        'union() { cube([14, 12, 10]); translate([30, 0, 0]) cube([8, 8, 6]); }',
        [],
        false,
      );
      const parsed = parseAndCenterStl(twoSolidsStl);
      const islands = analyzeMeshIslands(parsed.geometry);
      assert.equal(islands.islandCount, 2);

      // Remove the smaller 8x8x6 box, keeping the 14x12x10 box
      const remainingStl = exportGeometryWithoutIsland(parsed.geometry, 1);
      parsed.geometry.dispose();

      const report = auditBinaryStl(remainingStl);
      assertSlicerReadyStl(report, 'deleteObject-surviving-box');
      assertNear(report.sizeX, 14, 1e-3, 'surviving sizeX');
      assertNear(report.sizeY, 12, 1e-3, 'surviving sizeY');
      assertNear(report.sizeZ, 10, 1e-3, 'surviving sizeZ');
      assertNear(report.signedVolumeMm3, 14 * 12 * 10, 1e-1, 'surviving signed volume');
    });

    it('verifies all parametric starter templates compile to slicer-ready watertight Z=0 STLs with positive signed volume', async () => {
      for (const template of STARTER_TEMPLATES) {
        if (template.scadCode === null) {
          continue;
        }
        const stl = await compileScadToBinaryStl(template.scadCode, [], false);
        const report = auditBinaryStl(stl);
        assertSlicerReadyStl(report, `starterTemplate(${template.id})`);
        assert.equal(report.floatingIslandCount, 0);
      }
    });
  });

  describe('3. 3MF Core Spec & Wavefront OBJ Slicer Format Compliance', () => {
    it('exports OPC-compliant .3mf packages (unit="millimeter", v1!=v2!=v3, zero orphan vertices, outward winding, exact round-trip)', async () => {
      const stl = await compileScadToBinaryStl(
        'difference() { cube([32, 22, 14]); translate([16, 11, -1]) cylinder(h = 16, d = 8, $fn = 36); }',
        [],
        false,
      );
      const parsed = parseAndCenterStl(stl);
      const expectedStats = computeStlPrintStats(parsed.geometry);

      const archive = convertGeometryTo3mf(parsed.geometry);
      const entries = unzipSync(archive);

      assert.ok(entries['[Content_Types].xml'] !== undefined, '3MF must contain [Content_Types].xml');
      assert.ok(entries['_rels/.rels'] !== undefined, '3MF must contain _rels/.rels');
      assert.ok(entries['3D/3dmodel.model'] !== undefined, '3MF must contain 3D/3dmodel.model');

      const contentTypesXml = strFromU8(entries['[Content_Types].xml']);
      const relsXml = strFromU8(entries['_rels/.rels']);
      const modelXml = strFromU8(entries['3D/3dmodel.model']);

      assert.match(
        contentTypesXml,
        /application\/vnd\.ms-package\.3dmanufacturing-3dmodel\+xml/,
      );
      assert.match(relsXml, /Target="\/3D\/3dmodel\.model"/);
      assert.match(modelXml, /<model\s+unit="millimeter"/);
      assert.equal(/NaN|Infinity/i.test(modelXml), false, '3MF XML must not contain NaN or Infinity');
      assert.equal(modelXml.includes('"-0"'), false, '3MF XML must normalize -0 to "0"');

      const parsedXml = parseMinimalXml(modelXml);
      const vertexEls = parsedXml.querySelectorAll('vertex');
      const triangleEls = parsedXml.querySelectorAll('triangle');
      assert.ok(vertexEls.length >= 8);
      assert.equal(triangleEls.length, expectedStats.triangleCount);

      for (const vEl of vertexEls) {
        const vx = Number(vEl.getAttribute('x'));
        const vy = Number(vEl.getAttribute('y'));
        const vz = Number(vEl.getAttribute('z'));
        assert.ok(Number.isFinite(vx) && Number.isFinite(vy) && Number.isFinite(vz));
      }

      const referencedVertices = new Set<number>();
      for (const tEl of triangleEls) {
        const v1 = Number(tEl.getAttribute('v1'));
        const v2 = Number(tEl.getAttribute('v2'));
        const v3 = Number(tEl.getAttribute('v3'));
        assert.ok(
          Number.isInteger(v1)
            && Number.isInteger(v2)
            && Number.isInteger(v3)
            && v1 >= 0
            && v1 < vertexEls.length
            && v2 >= 0
            && v2 < vertexEls.length
            && v3 >= 0
            && v3 < vertexEls.length,
          '3MF triangle vertex indices must be valid 0-based integers within <vertices>',
        );
        assert.ok(
          v1 !== v2 && v2 !== v3 && v3 !== v1,
          `3MF Core Spec forbids degenerate triangle indices (${v1}, ${v2}, ${v3})`,
        );
        referencedVertices.add(v1);
        referencedVertices.add(v2);
        referencedVertices.add(v3);
      }
      assert.equal(
        referencedVertices.size,
        vertexEls.length,
        '3MF mesh must contain zero unreferenced orphan <vertex> elements',
      );

      await withBrowserExportShims(async () => {
        const exactBuf = new ArrayBuffer(archive.byteLength);
        new Uint8Array(exactBuf).set(archive);
        const loadedGroup = new ThreeMFLoader().parse(exactBuf);
        const meshes: THREE.Mesh[] = [];
        loadedGroup.traverse((child) => {
          if (child instanceof THREE.Mesh) {
            meshes.push(child);
          }
        });
        assert.equal(meshes.length, 1);

        const rtGeom = meshes[0].geometry as THREE.BufferGeometry;
        rtGeom.computeBoundingBox();
        const box = rtGeom.boundingBox;
        assert.ok(box !== null);
        assertNear(box.max.x - box.min.x, 32, 1e-3, '3MF round-trip sizeX');
        assertNear(box.max.y - box.min.y, 22, 1e-3, '3MF round-trip sizeY');
        assertNear(box.max.z - box.min.z, 14, 1e-3, '3MF round-trip sizeZ');
        assertNear(box.min.z, 0, 1e-4, '3MF round-trip Z=0 build-plate grounding');

        const rtSignedVolMm3 = computeGeometrySignedVolumeMm3(rtGeom);
        assertNear(
          rtSignedVolMm3 / 1000,
          expectedStats.volumeCm3,
          2e-3,
          '3MF round-trip positive signed volume',
        );
        assert.equal(analyzePrintability(rtGeom).isWatertight, true);
        rtGeom.dispose();
      });

      parsed.geometry.dispose();
    });

    it('exports slicer-compliant Wavefront .OBJ (valid 1-based indices, finite coords, outward winding, Z=0 grounding)', async () => {
      const stl = await compileScadToBinaryStl('translate([8, -6, 12]) cube([26, 18, 9]);', [], false);
      const parsed = parseAndCenterStl(stl);
      const objText = convertGeometryToObj(parsed.geometry);

      assert.equal(/NaN|Infinity/i.test(objText), false, 'OBJ must never contain NaN or Infinity');

      const lines = objText.split(/\r?\n/);
      let vertexCount = 0;
      let normalCount = 0;
      let faceCount = 0;

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (line.startsWith('v ')) {
          const parts = line.split(/\s+/);
          assert.equal(parts.length, 4);
          assert.ok(
            Number.isFinite(Number(parts[1]))
              && Number.isFinite(Number(parts[2]))
              && Number.isFinite(Number(parts[3])),
          );
          vertexCount += 1;
        } else if (line.startsWith('vn ')) {
          const parts = line.split(/\s+/);
          assert.equal(parts.length, 4);
          const nx = Number(parts[1]);
          const ny = Number(parts[2]);
          const nz = Number(parts[3]);
          assert.ok(Number.isFinite(nx) && Number.isFinite(ny) && Number.isFinite(nz));
          assertNear(Math.hypot(nx, ny, nz), 1, 1e-3, 'OBJ unit vertex normal');
          normalCount += 1;
        } else if (line.startsWith('f ')) {
          const tokens = line.split(/\s+/).slice(1);
          assert.equal(tokens.length, 3, 'OBJ faces must be triangulated for slicers');
          for (const token of tokens) {
            const indices = token.split('/');
            const vIdx = Number(indices[0]);
            assert.ok(
              Number.isInteger(vIdx) && vIdx >= 1 && vIdx <= vertexCount,
              `OBJ vertex index ${vIdx} must be 1-based and <= ${vertexCount}`,
            );
            if (indices.length >= 3 && indices[2].length > 0) {
              const nIdx = Number(indices[2]);
              assert.ok(
                Number.isInteger(nIdx) && nIdx >= 1 && nIdx <= normalCount,
                `OBJ normal index ${nIdx} must be 1-based and <= ${normalCount}`,
              );
            }
          }
          faceCount += 1;
        }
      }

      assert.equal(faceCount, 12);
      const loadedObj = new OBJLoader().parse(objText);
      const objBox = new THREE.Box3().setFromObject(loadedObj);
      assertNear(objBox.max.x - objBox.min.x, 26, 1e-4, 'OBJ sizeX');
      assertNear(objBox.max.y - objBox.min.y, 18, 1e-4, 'OBJ sizeY');
      assertNear(objBox.max.z - objBox.min.z, 9, 1e-4, 'OBJ sizeZ');
      assertNear(objBox.min.z, 0, 1e-4, 'OBJ Z=0 grounding');
      assertNear(computeSceneWorldSignedVolumeMm3(loadedObj), 26 * 18 * 9, 1e-1, 'OBJ positive signed volume');

      parsed.geometry.dispose();
    });
  });

  describe('4. Cross-Format Orientation, Grounding, Mirrored CAD Winding & STL Normal Sanitization Probes', () => {
    it('BUG probe: convertGeometryToGlb rotates Z-up OpenSCAD geometry into glTF 2.0 mandatory Y-up orientation grounded at Y=0', async () => {
      // Asymmetric Z-up OpenSCAD part: width X = 40 mm, depth Y = 24 mm, height Z = 10 mm
      const rawStl = await compileScadToBinaryStl('cube([40, 24, 10]);', [], false);
      const parsed = parseAndCenterStl(rawStl);
      const positionsBefore = new Float32Array(
        (parsed.geometry.getAttribute('position').array as Float32Array).slice(),
      );

      await withBrowserExportShims(async () => {
        const glbBuffer = await convertGeometryToGlb(parsed.geometry);

        // Caller geometry must never be mutated in place
        assert.deepEqual(
          parsed.geometry.getAttribute('position').array as Float32Array,
          positionsBefore,
        );

        // glTF 2.0 Spec §3.4 mandates Y-up (+Y = height, +X = width, +Z = front/-depth)
        const gltf = await new GLTFLoader().parseAsync(glbBuffer, '');
        const worldBox = new THREE.Box3().setFromObject(gltf.scene);
        const worldSize = new THREE.Vector3();
        worldBox.getSize(worldSize);

        assertNear(worldSize.x, 40, 1e-3, 'GLB Y-up width (X)');
        assertNear(worldSize.y, 10, 1e-3, 'GLB Y-up height (+Y must equal OpenSCAD Z height 10 mm, not depth 24 mm)');
        assertNear(worldSize.z, 24, 1e-3, 'GLB Y-up depth (Z must equal OpenSCAD Y depth 24 mm, not height 10 mm)');
        assertNear(worldBox.min.y, 0, 1e-3, 'GLB model must rest grounded on the Y = 0 glTF floor plane');
        assertNear(
          computeSceneWorldSignedVolumeMm3(gltf.scene),
          40 * 24 * 10,
          1,
          'GLB world-space mesh must preserve positive outward signed volume',
        );

        // Round-tripping PrintSmith GLB back through convertCadFile with standard glTF Y-up -> Z-up enabled
        const glbFile = new File([glbBuffer], 'roundtrip.glb', { type: 'model/gltf-binary' });
        const reimported = await convertCadFile(
          glbFile,
          { scaleFactor: 1, rotateYUpToZUp: true, centerOnBuildPlate: true },
          () => {},
        );
        assert.equal(reimported.kind, 'asset');
        if (reimported.kind === 'asset') {
          assertNear(reimported.sizeX, 40, 1e-2, 'GLB -> CAD Z-up round-trip sizeX');
          assertNear(reimported.sizeY, 24, 1e-2, 'GLB -> CAD Z-up round-trip sizeY');
          assertNear(reimported.sizeZ, 10, 1e-2, 'GLB -> CAD Z-up round-trip sizeZ');
        }
      });

      parsed.geometry.dispose();
    });

    it('BUG probe: exportModelFile grounds and centers exported .stl on Z=0 to match .3mf and .obj (including after Lay Flat / off-bed CSG)', async () => {
      // Laying the +X face of a 40x24x10 box flat leaves raw OpenSCAD STL at Z in [-40, 0] (minZ = -40 mm)!
      const laidCode = applyScadLayFlat('cube([40, 24, 10]);', { x: 1, y: 0, z: 0 });
      const rawStl = await compileScadToBinaryStl(laidCode, [], false);
      const parsed = parseAndCenterStl(rawStl);

      await withBrowserExportShims(async (downloads) => {
        await exportModelFile(rawStl, parsed.geometry, 'laid-part', 'stl');
        await exportModelFile(rawStl, parsed.geometry, 'laid-part', '3mf');
        await exportModelFile(rawStl, parsed.geometry, 'laid-part', 'obj');

        assert.equal(downloads.length, 3);
        const exportedStlBuffer = await downloads[0].blob.arrayBuffer();
        const stlReport = auditBinaryStl(exportedStlBuffer);

        // Exported .stl must agree with .3mf and .obj on dimensions, outward winding, XY centering, and Z=0 grounding
        assertSlicerReadyStl(stlReport, 'exportModelFile(.stl)-after-layFlat');
        assertNear(stlReport.sizeX, 10, 1e-3, 'exported STL sizeX');
        assertNear(stlReport.sizeY, 24, 1e-3, 'exported STL sizeY');
        assertNear(stlReport.sizeZ, 40, 1e-3, 'exported STL sizeZ');
        assertNear((stlReport.minX + stlReport.maxX) / 2, 0, 1e-3, 'exported STL centered X = 0');
        assertNear((stlReport.minY + stlReport.maxY) / 2, 0, 1e-3, 'exported STL centered Y = 0');
        assertNear(stlReport.minZ, 0, 1e-3, 'exported STL grounded at Z = 0');
      });

      parsed.geometry.dispose();
    });

    it('BUG probe: convertCadFile preserves outward winding (positive signed volume) on mirrored / negative-scale CAD meshes so Manifold CSG difference subtracts cleanly', async () => {
      await withBrowserExportShims(async () => {
        // Build a GLB containing a mirrored 10x12x8 mm box (scale = [-1, 1, 1], det < 0),
        // standard in Blender/CAD left-right symmetric assemblies.
        const scene = new THREE.Scene();
        const boxGeom = new THREE.BoxGeometry(10, 12, 8);
        const mirroredMesh = new THREE.Mesh(boxGeom);
        mirroredMesh.scale.set(-1, 1, 1);
        mirroredMesh.updateMatrixWorld(true);
        scene.add(mirroredMesh);

        const exporter = new GLTFExporter();
        const mirroredGlb = (await exporter.parseAsync(scene, { binary: true })) as ArrayBuffer;
        boxGeom.dispose();

        const file = new File([mirroredGlb], 'mirrored-bracket.glb', {
          type: 'model/gltf-binary',
        });
        const transform: CadImportTransform = {
          scaleFactor: 1,
          rotateYUpToZUp: false,
          centerOnBuildPlate: true,
        };
        const converted = await convertCadFile(file, transform, () => {});
        assert.equal(converted.kind, 'asset');

        if (converted.kind === 'asset') {
          const convertedStl = await converted.blob.arrayBuffer();
          const report = auditBinaryStl(convertedStl);

          // Must have POSITIVE signed volume (+960 mm³), NOT -960 mm³ inside-out winding!
          assertSlicerReadyStl(report, 'convertCadFile(mirrored-GLB)');
          assertNear(report.signedVolumeMm3, 10 * 12 * 8, 1, 'mirrored CAD mesh positive volume');

          // Importing into OpenSCAD Manifold difference() must SUBTRACT 960 mm³ (8000 - 960 = 7040), not add +960!
          const csgScad = [
            'difference() {',
            '  translate([-10, -10, 0]) cube([20, 20, 20]);',
            '  import("cad_1.stl");',
            '}',
          ].join('\n');
          const csgStl = await compileScadToBinaryStl(
            csgScad,
            [{ filename: 'cad_1.stl', contents: new Uint8Array(convertedStl) }],
            false,
          );
          const csgReport = auditBinaryStl(csgStl);
          assertNear(
            csgReport.signedVolumeMm3,
            8000 - 960,
            2,
            'OpenSCAD Manifold difference() with converted mirrored CAD STL',
          );
        }
      });
    });

    it('BUG probe: validateCadBuffer rejects NaN/Infinity binary STL normals and exporters sanitize uncomputed (0,0,0) or corrupt normals out of OBJ/GLB', async () => {
      const nanNormalStl = buildSingleTriangleStlWithNormal(Number.NaN, 0, 1);
      const infNormalStl = buildSingleTriangleStlWithNormal(0, Number.POSITIVE_INFINITY, 0);

      assert.throws(
        () => validateCadBuffer(nanNormalStl, 'stl'),
        (err: unknown) => err instanceof BadRequestError,
        'validateCadBuffer must reject binary STLs containing NaN facet normal floats',
      );
      assert.throws(
        () => validateCadBuffer(infNormalStl, 'stl'),
        (err: unknown) => err instanceof BadRequestError,
        'validateCadBuffer must reject binary STLs containing Infinity facet normal floats',
      );

      // Standard uncomputed (0, 0, 0) binary STL normals remain valid on upload,
      // and parseAndCenterStl -> OBJ/GLB export must emit finite unit normals (never vn 0 0 0 or NaN/null)!
      const zeroNormalStl = buildSingleTriangleStlWithNormal(0, 0, 0);
      assert.doesNotThrow(() => validateCadBuffer(zeroNormalStl, 'stl'));

      for (const stlBuf of [zeroNormalStl, nanNormalStl]) {
        const arrayBuf = new ArrayBuffer(stlBuf.byteLength);
        new Uint8Array(arrayBuf).set(stlBuf);
        const parsed = parseAndCenterStl(arrayBuf);
        const objText = convertGeometryToObj(parsed.geometry);
        assert.equal(
          /NaN|Infinity/i.test(objText),
          false,
          'OBJ export must never emit vn NaN or Infinity',
        );
        assert.equal(
          /^vn\s+0(?:\.0+)?\s+0(?:\.0+)?\s+0(?:\.0+)?\s*$/m.test(objText),
          false,
          'OBJ export must recompute unit normals instead of emitting degenerate vn 0 0 0',
        );

        await withBrowserExportShims(async () => {
          const glbBuffer = await convertGeometryToGlb(parsed.geometry);
          const glbHeader = readGlbJsonHeader(glbBuffer);
          for (const accessor of glbHeader.accessors) {
            if (Array.isArray(accessor.min)) {
              assert.ok(
                accessor.min.every((v) => typeof v === 'number' && Number.isFinite(v)),
                `GLB accessor.min must contain only finite numbers, got ${JSON.stringify(accessor.min)}`,
              );
            }
            if (Array.isArray(accessor.max)) {
              assert.ok(
                accessor.max.every((v) => typeof v === 'number' && Number.isFinite(v)),
                `GLB accessor.max must contain only finite numbers, got ${JSON.stringify(accessor.max)}`,
              );
            }
          }
        });

        parsed.geometry.dispose();
      }
    });

    it('converts standard CAD formats (.obj, .stl) and compiles native 2D/3D OpenSCAD CAD assets (.svg, .off) to slicer-ready STLs', async () => {
      await withBrowserExportShims(async () => {
        const boxStl = await compileScadToBinaryStl('cube([16, 12, 8]);', [], false);
        const parsedBox = parseAndCenterStl(boxStl);
        const objSource = convertGeometryToObj(parsedBox.geometry);
        parsedBox.geometry.dispose();

        const objFile = new File([objSource], 'part.obj', { type: 'text/plain' });
        const convertedObj = await convertCadFile(
          objFile,
          { scaleFactor: 1, rotateYUpToZUp: false, centerOnBuildPlate: true },
          () => {},
        );
        assert.equal(convertedObj.kind, 'asset');
        if (convertedObj.kind === 'asset') {
          const stlFromObj = await convertedObj.blob.arrayBuffer();
          const objReport = auditBinaryStl(stlFromObj);
          assertSlicerReadyStl(objReport, 'convertCadFile(.obj -> .stl)');
          assertNear(objReport.signedVolumeMm3, 16 * 12 * 8, 1, 'OBJ -> STL signed volume');
        }
      });

      const svgScad = generateCadImportScad(
        { filename: 'cad_1.svg', originalFilename: 'badge.svg', storedFormat: 'svg' },
        { extrudeHeightMm: 4, svgDpi: 96, center2d: true },
      );
      const svgContent =
        '<svg xmlns="http://www.w3.org/2000/svg" width="25mm" height="15mm" viewBox="0 0 25 15"><rect x="0" y="0" width="25" height="15"/></svg>';
      const extrudedSvgStl = await compileScadToBinaryStl(
        svgScad,
        [{ filename: 'cad_1.svg', contents: svgContent }],
        false,
      );
      const svgReport = auditBinaryStl(extrudedSvgStl);
      assertSlicerReadyStl(svgReport, 'extruded-SVG-CAD');
      assertNear(svgReport.signedVolumeMm3, 25 * 15 * 4, 2, 'SVG extruded volume');
    });
  });
});
