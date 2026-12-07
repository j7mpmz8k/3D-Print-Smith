// Pure TypeScript client-side CAD converter and OpenSCAD template generator.
// Normalizes B-Rep (.step/.stp/.iges/.igs/.brep) via lazy occtImportWorker and
// 3D meshes (.stl/.obj/.ply/.3mf/.glb/.gltf/.amf/.dae) via Three.js loaders
// into canonical binary STL, while validating native OpenSCAD formats
// (.scad/.svg/.dxf/.off). Zero React imports.

import * as THREE from 'three';
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js';
import { AMFLoader } from 'three/examples/jsm/loaders/AMFLoader.js';
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import type { CadStoredFormat } from '../api/cadAssetsApi';
import type {
  OcctBrepFormat,
  OcctPackedMesh,
  OcctWorkerRequest,
  OcctWorkerResponse,
} from '../workers/occtImportWorker';

interface BinaryStlMetrics {
  triangleCount: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
}

interface ScadConversionResult {
  kind: 'scad';
  originalFilename: string;
  sourceFormat: 'scad';
  scadCode: string;
}

interface AssetConversionResult {
  kind: 'asset';
  originalFilename: string;
  sourceFormat: string;
  storedFormat: CadStoredFormat;
  blob: Blob;
  uploadFilename: string;
  triangleCount: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
  supportsTransform: boolean;
  canDownloadStl: boolean;
}

interface ActiveOcctJob {
  id: number;
  timeoutId: ReturnType<typeof setTimeout>;
  resolve: (meshes: OcctPackedMesh[]) => void;
  reject: (error: Error) => void;
}

interface CachedParsedMesh {
  file: File;
  sourceFormat: string;
  object: THREE.Object3D;
}

interface CadScadAssetInput {
  filename: string;
  originalFilename: string;
  storedFormat: CadStoredFormat;
}

interface CadScadOptions {
  extrudeHeightMm: number;
  svgDpi: number;
  center2d: boolean;
}

const CAD_STL_HEADER_LABEL = 'PrintSmith CAD binary STL';
const MAX_SCAD_BYTES = 1 * 1024 * 1024;
const MAX_ASSET_BYTES = 25 * 1024 * 1024;
const MAX_RAW_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_STL_TRIANGLES = 500000;
const MAX_OFF_VERTICES = 500000;
const MAX_CAD_ASSET_ID = 2147483647;
const OCCT_TIMEOUT_MS = 90000;
const GLB_MAGIC = 0x46546c67;
const GLB_CHUNK_TYPE_JSON = 0x4e4f534a;

const ALLOWED_CAD_FILENAME_PATTERN = /^cad_([1-9]\d*)\.(stl|svg|dxf|off)$/;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;
const SVG_FORBIDDEN_TAG_PATTERN =
  /<\s*(?:[a-z0-9_-]+:)?(?:script|foreignobject|iframe|embed|object|animate|animatemotion|animatetransform|set|a|audio|video|feimage|style)\b/i;
const SVG_DOCTYPE_ENTITY_PATTERN = /<!\s*(?:doctype|entity)\b/i;
const SVG_XML_STYLESHEET_PATTERN = /<\?\s*xml-stylesheet\b/i;
const SVG_EVENT_HANDLER_PATTERN = /\bon[a-z]+\s*=/i;
const SVG_HREF_ATTR_PATTERN = /\b(?:[a-z0-9_-]+:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const SVG_LOCAL_HREF_PATTERN = /^#[A-Za-z0-9_.:-]+$/;
const SVG_CSS_URL_PATTERN = /\burl\s*\(\s*([^)]*)\)/gi;

const SUPPORTED_FORMATS = new Set<string>([
  'scad',
  'stl',
  'obj',
  'ply',
  '3mf',
  'glb',
  'gltf',
  'amf',
  'dae',
  'off',
  'svg',
  'dxf',
  'step',
  'stp',
  'iges',
  'igs',
  'brep',
]);

const MESH_OR_BREP_FORMATS = new Set<string>([
  'stl',
  'obj',
  'ply',
  '3mf',
  'glb',
  'gltf',
  'amf',
  'dae',
  'step',
  'stp',
  'iges',
  'igs',
  'brep',
]);

const CAD_2D_FORMATS = new Set<string>(['svg', 'dxf']);
const ALLOWED_OFF_HEADERS = new Set<string>(['OFF', 'COFF', 'NOFF', 'STOFF']);

let occtWorker: Worker | null = null;
let nextOcctRequestId = 0;
let activeOcctJob: ActiveOcctJob | null = null;
let cachedParsedMesh: CachedParsedMesh | null = null;

function toExactArrayBuffer(view: ArrayBufferView): ArrayBuffer {
  const copy = new Uint8Array(view.byteLength);
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
  return copy.buffer;
}

function replaceExtensionWithStl(filename: string): string {
  const trimmed = filename.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0) {
    return `${trimmed}.stl`;
  }
  return `${trimmed.slice(0, lastDot)}.stl`;
}

function formatScadNumber(value: number): string {
  return Number(value.toFixed(4)).toString();
}

function formatDimensionValue(mm: number): string {
  if (Math.abs(mm) < 1 && mm !== 0) {
    return Number(mm.toFixed(2)).toString();
  }
  return Number(mm.toFixed(1)).toString();
}

function sanitizeScadComment(text: string): string {
  const normalized = text.replace(/[\r\n]+/g, ' ');
  let clean = '';
  for (const char of normalized) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    clean += char;
  }
  return clean.trim();
}

function stripAsciiControlAndWhitespace(text: string): string {
  let result = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) {
      continue;
    }
    result += char;
  }
  return result;
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/gi, (full, hex, dec, named) => {
    if (typeof hex === 'string') {
      const codePoint = parseInt(hex, 16);
      if (Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
        return String.fromCodePoint(codePoint);
      }
      return full;
    }
    if (typeof dec === 'string') {
      const codePoint = parseInt(dec, 10);
      if (Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
        return String.fromCodePoint(codePoint);
      }
      return full;
    }
    if (typeof named === 'string') {
      switch (named.toLowerCase()) {
        case 'colon':
          return ':';
        case 'tab':
          return '\t';
        case 'newline':
          return '\n';
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default:
          return full;
      }
    }
    return full;
  });
}

async function readBinaryBuffer(file: File, label: string): Promise<ArrayBuffer> {
  if (file.size > MAX_RAW_INPUT_BYTES) {
    const maxMb = Math.round(MAX_RAW_INPUT_BYTES / (1024 * 1024));
    throw new Error(`${label} exceeds the ${maxMb} MB input size limit.`);
  }
  return toExactArrayBuffer(new Uint8Array(await file.arrayBuffer()));
}

async function readUtf8Text(file: File, maxBytes: number, label: string): Promise<string> {
  if (file.size > maxBytes) {
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    throw new Error(`${label} exceeds the ${maxMb} MB limit.`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  for (const byte of bytes) {
    if (byte === 0) {
      throw new Error(`${label} contains binary NUL bytes and cannot be read as text.`);
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${label} is not valid UTF-8 text.`);
  }
}

function disposeMaterial(material: THREE.Material): void {
  for (const value of Object.values(material)) {
    if (value instanceof THREE.Texture) {
      const image: unknown = value.image;
      if (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap) {
        image.close();
      }
      value.dispose();
    }
  }
  material.dispose();
}

function disposeObject3D(root: THREE.Object3D): void {
  root.traverse((child) => {
    if (
      child instanceof THREE.Mesh
      || child instanceof THREE.Line
      || child instanceof THREE.Points
    ) {
      if (child.geometry instanceof THREE.BufferGeometry) {
        child.geometry.dispose();
      }
      if (Array.isArray(child.material)) {
        for (const material of child.material) {
          if (material instanceof THREE.Material) {
            disposeMaterial(material);
          }
        }
      } else if (child.material instanceof THREE.Material) {
        disposeMaterial(child.material);
      }
    } else if (child instanceof THREE.Sprite) {
      disposeMaterial(child.material);
    }
  });
}

function clearCachedParsedMesh(): void {
  if (cachedParsedMesh !== null) {
    disposeObject3D(cachedParsedMesh.object);
    cachedParsedMesh = null;
  }
}

function inspectBinaryStl(buffer: ArrayBuffer): BinaryStlMetrics {
  if (buffer.byteLength < 84) {
    throw new Error('Converted STL is empty or truncated.');
  }
  if (buffer.byteLength > MAX_ASSET_BYTES) {
    throw new Error(
      'Converted binary STL exceeds the 25 MB upload limit. Try simplifying the mesh before importing.',
    );
  }

  const view = new DataView(buffer);
  const triangleCount = view.getUint32(80, true);
  if (triangleCount < 1) {
    throw new Error('Converted model contains no triangles.');
  }
  if (triangleCount > MAX_STL_TRIANGLES) {
    throw new Error(
      `Converted model has ${triangleCount.toLocaleString()} triangles, exceeding the ${MAX_STL_TRIANGLES.toLocaleString()} triangle limit.`,
    );
  }
  const expectedBytes = 84 + triangleCount * 50;
  if (expectedBytes !== buffer.byteLength) {
    throw new Error('Converted binary STL header does not match its byte length.');
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  let offset = 84;
  while (offset < buffer.byteLength) {
    const nx = view.getFloat32(offset, true);
    const ny = view.getFloat32(offset + 4, true);
    const nz = view.getFloat32(offset + 8, true);
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
      throw new Error('Converted STL contains non-finite facet normal values.');
    }
    let vertexOffset = offset + 12;
    const vertexEnd = offset + 48;
    while (vertexOffset < vertexEnd) {
      const vx = view.getFloat32(vertexOffset, true);
      const vy = view.getFloat32(vertexOffset + 4, true);
      const vz = view.getFloat32(vertexOffset + 8, true);
      if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) {
        throw new Error('Converted STL contains non-finite vertex coordinates.');
      }
      if (vx < minX) {
        minX = vx;
      }
      if (vy < minY) {
        minY = vy;
      }
      if (vz < minZ) {
        minZ = vz;
      }
      if (vx > maxX) {
        maxX = vx;
      }
      if (vy > maxY) {
        maxY = vy;
      }
      if (vz > maxZ) {
        maxZ = vz;
      }
      vertexOffset += 12;
    }
    offset += 50;
  }

  const sizeX = maxX - minX;
  const sizeY = maxY - minY;
  const sizeZ = maxZ - minZ;
  if (!Number.isFinite(sizeX) || !Number.isFinite(sizeY) || !Number.isFinite(sizeZ)) {
    throw new Error('Converted STL bounds exceed finite limits.');
  }
  if (sizeX === 0 && sizeY === 0 && sizeZ === 0) {
    throw new Error('Converted STL has zero spatial extent (degenerate mesh).');
  }

  return {
    triangleCount,
    sizeX,
    sizeY,
    sizeZ,
    bboxMin: [minX, minY, minZ],
    bboxMax: [maxX, maxY, maxZ],
  };
}

interface BinaryStlMeshEntry {
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  index: THREE.BufferAttribute | null;
  matrixWorld: THREE.Matrix4;
  mirrored: boolean;
  triangleCount: number;
}

function writeObject3DToBinaryStl(root: THREE.Object3D): ArrayBuffer {
  const entries: BinaryStlMeshEntry[] = [];
  let totalTriangles = 0;

  root.traverse((child) => {
    if (!(child instanceof THREE.Mesh)) {
      return;
    }
    if (!(child.geometry instanceof THREE.BufferGeometry)) {
      return;
    }
    const position = child.geometry.getAttribute('position');
    if (position === undefined) {
      return;
    }
    const index = child.geometry.getIndex();
    const triangleCount =
      index !== null ? Math.floor(index.count / 3) : Math.floor(position.count / 3);
    if (triangleCount < 1) {
      return;
    }
    totalTriangles += triangleCount;
    if (totalTriangles > MAX_STL_TRIANGLES) {
      throw new Error(
        `Converted model has ${totalTriangles.toLocaleString()} triangles, exceeding the ${MAX_STL_TRIANGLES.toLocaleString()} triangle limit.`,
      );
    }
    entries.push({
      position,
      index,
      matrixWorld: child.matrixWorld,
      mirrored: child.matrixWorld.determinant() < 0,
      triangleCount,
    });
  });

  if (totalTriangles < 1) {
    throw new Error('Converted model contains no triangles.');
  }

  const buffer = new ArrayBuffer(84 + totalTriangles * 50);
  const headerBytes = new Uint8Array(buffer, 0, 80);
  for (const [index, char] of Array.from(CAD_STL_HEADER_LABEL).entries()) {
    if (index >= 80) {
      break;
    }
    headerBytes[index] = char.charCodeAt(0);
  }

  const view = new DataView(buffer);
  view.setUint32(80, totalTriangles, true);

  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const edge1 = new THREE.Vector3();
  const edge2 = new THREE.Vector3();
  const normal = new THREE.Vector3();

  let offset = 84;
  for (const entry of entries) {
    const position = entry.position;
    const indexAttr = entry.index;
    const matrixWorld = entry.matrixWorld;
    let triIndex = 0;
    while (triIndex < entry.triangleCount) {
      const base = triIndex * 3;
      const i0 = indexAttr !== null ? indexAttr.getX(base) : base;
      const i1 = indexAttr !== null ? indexAttr.getX(base + 1) : base + 1;
      const i2 = indexAttr !== null ? indexAttr.getX(base + 2) : base + 2;

      vA.fromBufferAttribute(position, i0).applyMatrix4(matrixWorld);
      vB.fromBufferAttribute(position, i1).applyMatrix4(matrixWorld);
      vC.fromBufferAttribute(position, i2).applyMatrix4(matrixWorld);

      const v1 = entry.mirrored ? vC : vB;
      const v2 = entry.mirrored ? vB : vC;

      edge1.subVectors(v1, vA);
      edge2.subVectors(v2, vA);
      normal.crossVectors(edge1, edge2);
      const normalLength = normal.length();
      if (normalLength > 0) {
        normal.divideScalar(normalLength);
      } else {
        normal.set(0, 0, 0);
      }

      view.setFloat32(offset, normal.x, true);
      view.setFloat32(offset + 4, normal.y, true);
      view.setFloat32(offset + 8, normal.z, true);
      view.setFloat32(offset + 12, vA.x, true);
      view.setFloat32(offset + 16, vA.y, true);
      view.setFloat32(offset + 20, vA.z, true);
      view.setFloat32(offset + 24, v1.x, true);
      view.setFloat32(offset + 28, v1.y, true);
      view.setFloat32(offset + 32, v1.z, true);
      view.setFloat32(offset + 36, v2.x, true);
      view.setFloat32(offset + 40, v2.y, true);
      view.setFloat32(offset + 44, v2.z, true);
      view.setUint16(offset + 48, 0, true);

      offset += 50;
      triIndex += 1;
    }
  }

  return buffer;
}

function applyTransformAndExportStl(
  sourceObject: THREE.Object3D,
  transform: CadImportTransform,
): { buffer: ArrayBuffer; metrics: BinaryStlMetrics } {
  if (
    !Number.isFinite(transform.scaleFactor) ||
    transform.scaleFactor <= 0 ||
    transform.scaleFactor > 1000000
  ) {
    throw new Error('Scale factor must be a positive finite number.');
  }

  const pivot = new THREE.Group();
  pivot.add(sourceObject);

  try {
    if (transform.rotateYUpToZUp) {
      pivot.rotation.x = Math.PI / 2;
    }
    if (transform.scaleFactor !== 1) {
      pivot.scale.setScalar(transform.scaleFactor);
    }
    pivot.updateMatrixWorld(true);

    if (transform.centerOnBuildPlate) {
      const box = new THREE.Box3().setFromObject(pivot);
      if (!box.isEmpty()) {
        const centerX = (box.min.x + box.max.x) / 2;
        const centerY = (box.min.y + box.max.y) / 2;
        const minZ = box.min.z;
        pivot.position.set(-centerX, -centerY, -minZ);
        pivot.updateMatrixWorld(true);
      }
    }

    const buffer = writeObject3DToBinaryStl(pivot);
    const metrics = inspectBinaryStl(buffer);
    return { buffer, metrics };
  } finally {
    pivot.remove(sourceObject);
    sourceObject.updateMatrixWorld(true);
  }
}

function terminateOcctWorker(errorMessage: string): void {
  if (occtWorker !== null) {
    occtWorker.terminate();
    occtWorker = null;
  }
  if (activeOcctJob !== null) {
    const job = activeOcctJob;
    activeOcctJob = null;
    clearTimeout(job.timeoutId);
    job.reject(new Error(errorMessage));
  }
}

function ensureOcctWorker(): Worker {
  if (occtWorker !== null) {
    return occtWorker;
  }

  const worker = new Worker(new URL('../workers/occtImportWorker.ts', import.meta.url), {
    type: 'module',
  });

  worker.onmessage = (event: MessageEvent<OcctWorkerResponse>) => {
    const response = event.data;
    if (activeOcctJob === null || activeOcctJob.id !== response.id) {
      return;
    }
    const job = activeOcctJob;
    activeOcctJob = null;
    clearTimeout(job.timeoutId);
    if (occtWorker === worker) {
      occtWorker.terminate();
      occtWorker = null;
    } else {
      worker.terminate();
    }
    if (response.ok) {
      job.resolve(response.meshes);
    } else {
      job.reject(new Error(response.error));
    }
  };

  worker.onerror = (event: ErrorEvent) => {
    const message =
      event.message.length > 0 ? event.message : 'CAD triangulation worker failed unexpectedly.';
    terminateOcctWorker(message);
  };

  occtWorker = worker;
  return worker;
}

function triangulateBrepInWorker(
  format: OcctBrepFormat,
  buffer: ArrayBuffer,
): Promise<OcctPackedMesh[]> {
  if (activeOcctJob !== null) {
    terminateOcctWorker('CAD conversion was superseded by a newer file.');
  }

  const worker = ensureOcctWorker();
  nextOcctRequestId += 1;
  const id = nextOcctRequestId;

  return new Promise<OcctPackedMesh[]>((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      if (activeOcctJob !== null && activeOcctJob.id === id) {
        terminateOcctWorker('CAD triangulation timed out after 90 seconds.');
      }
    }, OCCT_TIMEOUT_MS);

    activeOcctJob = { id, timeoutId, resolve, reject };
    const request: OcctWorkerRequest = { id, format, buffer };
    worker.postMessage(request, [buffer]);
  });
}

function buildGroupFromOcctMeshes(meshes: OcctPackedMesh[]): THREE.Group {
  const group = new THREE.Group();
  for (const meshData of meshes) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(meshData.positions, 3));
    if (meshData.indices !== null) {
      geometry.setIndex(new THREE.BufferAttribute(meshData.indices, 1));
    }
    group.add(new THREE.Mesh(geometry));
  }
  return group;
}

function mapBrepFormat(sourceFormat: string): OcctBrepFormat | null {
  switch (sourceFormat) {
    case 'step':
    case 'stp':
      return 'step';
    case 'iges':
    case 'igs':
      return 'iges';
    case 'brep':
      return 'brep';
    default:
      return null;
  }
}

function checkGltfUriArray(
  container: Record<string, unknown>,
  key: string,
  description: string,
  formatLabel: string,
): void {
  if (!(key in container)) {
    return;
  }
  const entries = container[key];
  if (!Array.isArray(entries)) {
    return;
  }
  for (const entry of entries) {
    if (typeof entry === 'object' && entry !== null && 'uri' in entry) {
      const uri = (entry as { uri: unknown }).uri;
      if (typeof uri === 'string') {
        const normalized = uri.trim().toLowerCase();
        if (normalized.length > 0 && !normalized.startsWith('data:')) {
          throw new Error(
            `This ${formatLabel} file references an external ${description}. Export as a single-file .glb or embedded .gltf instead.`,
          );
        }
      }
    }
  }
}

function checkGltfExternalDependencies(gltfText: string, formatLabel: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(gltfText) as unknown;
  } catch {
    throw new Error(`${formatLabel} file is not valid JSON.`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return;
  }
  const container = parsed as Record<string, unknown>;
  checkGltfUriArray(container, 'buffers', 'binary buffer', formatLabel);
  checkGltfUriArray(container, 'images', 'image texture', formatLabel);
}

function checkGlbExternalDependencies(buffer: ArrayBuffer): void {
  if (buffer.byteLength < 20) {
    throw new Error('GLB file is truncated or invalid.');
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new Error('File does not have a valid GLB header.');
  }
  const chunkLength = view.getUint32(12, true);
  const chunkType = view.getUint32(16, true);
  if (chunkType !== GLB_CHUNK_TYPE_JSON || 20 + chunkLength > buffer.byteLength) {
    throw new Error('GLB file is missing a valid JSON chunk.');
  }
  let jsonText: string;
  try {
    jsonText = new TextDecoder('utf-8', { fatal: true }).decode(
      new Uint8Array(buffer, 20, chunkLength),
    );
  } catch {
    throw new Error('GLB JSON chunk is not valid UTF-8.');
  }
  checkGltfExternalDependencies(jsonText, '.glb');
}

async function parseMeshObject(
  file: File,
  sourceFormat: string,
  onProgress: (status: string) => void,
): Promise<THREE.Object3D> {
  switch (sourceFormat) {
    case 'stl': {
      onProgress('Parsing STL mesh...');
      const buffer = await readBinaryBuffer(file, 'STL file');
      const geometry = new STLLoader().parse(buffer);
      const group = new THREE.Group();
      group.add(new THREE.Mesh(geometry));
      return group;
    }
    case 'obj': {
      onProgress('Parsing OBJ mesh...');
      const text = await readUtf8Text(file, MAX_RAW_INPUT_BYTES, 'OBJ file');
      return new OBJLoader().parse(text);
    }
    case 'ply': {
      onProgress('Parsing PLY mesh...');
      const buffer = await readBinaryBuffer(file, 'PLY file');
      const geometry = new PLYLoader().parse(buffer);
      if (geometry.index === null || geometry.index.count < 3) {
        geometry.dispose();
        throw new Error(
          'PLY file contains no triangle faces (point clouds cannot be imported as 3D meshes).',
        );
      }
      const group = new THREE.Group();
      group.add(new THREE.Mesh(geometry));
      return group;
    }
    case 'glb': {
      onProgress('Parsing GLB model...');
      const buffer = await readBinaryBuffer(file, 'GLB file');
      checkGlbExternalDependencies(buffer);
      const gltf = await new GLTFLoader().parseAsync(buffer, '');
      const scene: THREE.Object3D | undefined = gltf.scene;
      if (scene === undefined || scene === null) {
        if (Array.isArray(gltf.scenes)) {
          for (const extraScene of gltf.scenes) {
            disposeObject3D(extraScene);
          }
        }
        throw new Error('GLB file contains no 3D scene.');
      }
      if (Array.isArray(gltf.scenes)) {
        for (const extraScene of gltf.scenes) {
          if (extraScene !== scene) {
            disposeObject3D(extraScene);
          }
        }
      }
      return scene;
    }
    case 'gltf': {
      onProgress('Parsing glTF model...');
      const text = await readUtf8Text(file, MAX_RAW_INPUT_BYTES, 'glTF file');
      checkGltfExternalDependencies(text, '.gltf');
      const gltf = await new GLTFLoader().parseAsync(text, '');
      const scene: THREE.Object3D | undefined = gltf.scene;
      if (scene === undefined || scene === null) {
        if (Array.isArray(gltf.scenes)) {
          for (const extraScene of gltf.scenes) {
            disposeObject3D(extraScene);
          }
        }
        throw new Error('glTF file contains no 3D scene.');
      }
      if (Array.isArray(gltf.scenes)) {
        for (const extraScene of gltf.scenes) {
          if (extraScene !== scene) {
            disposeObject3D(extraScene);
          }
        }
      }
      return scene;
    }
    case '3mf': {
      onProgress('Parsing 3MF model...');
      const buffer = await readBinaryBuffer(file, '3MF file');
      return new ThreeMFLoader().parse(buffer);
    }
    case 'amf': {
      onProgress('Parsing AMF model...');
      const buffer = await readBinaryBuffer(file, 'AMF file');
      return new AMFLoader().parse(buffer);
    }
    case 'dae': {
      onProgress('Parsing Collada DAE model...');
      const text = await readUtf8Text(file, MAX_RAW_INPUT_BYTES, 'Collada file');
      const collada = new ColladaLoader().parse(text, '');
      const scene: THREE.Object3D | undefined = collada.scene;
      if (scene === undefined || scene === null) {
        throw new Error('Collada DAE file contains no 3D scene.');
      }
      return scene;
    }
    default:
      throw new Error(`Unsupported mesh format: .${sourceFormat}`);
  }
}

function skipAsciiWhitespace(text: string, start: number): number {
  let pos = start;
  while (pos < text.length) {
    const code = text.charCodeAt(pos);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      break;
    }
    pos += 1;
  }
  return pos;
}

function hasSvgRootElement(text: string): boolean {
  let pos = skipAsciiWhitespace(text, 0);
  if (text.slice(pos, pos + 5).toLowerCase() === '<?xml') {
    const nextCode = pos + 5 < text.length ? text.charCodeAt(pos + 5) : 0;
    if (nextCode === 0x20 || nextCode === 0x09 || nextCode === 0x0a || nextCode === 0x0d) {
      const piEnd = text.indexOf('?>', pos + 5);
      if (piEnd === -1) {
        return false;
      }
      pos = piEnd + 2;
    }
  }
  while (pos < text.length) {
    pos = skipAsciiWhitespace(text, pos);
    if (!text.startsWith('<!--', pos)) {
      break;
    }
    const commentEnd = text.indexOf('-->', pos + 4);
    if (commentEnd === -1) {
      return false;
    }
    pos = commentEnd + 3;
  }
  pos = skipAsciiWhitespace(text, pos);
  return /^<svg[\s>/]/i.test(text.slice(pos, pos + 5));
}

function stripOptionalCssQuotes(rawTarget: string): string {
  const trimmed = rawTarget.trim();
  if (
    trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"'))
      || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function hasDisallowedSvgCssUrl(text: string): boolean {
  for (const match of text.matchAll(SVG_CSS_URL_PATTERN)) {
    const rawTarget = match[1] !== undefined ? match[1] : '';
    const target = stripOptionalCssQuotes(decodeXmlEntities(rawTarget));
    if (!SVG_LOCAL_HREF_PATTERN.test(target)) {
      return true;
    }
  }
  return false;
}

function validateSvgText(svgText: string): void {
  const withoutBom = svgText.startsWith('\uFEFF') ? svgText.slice(1) : svgText;
  if (!hasSvgRootElement(withoutBom)) {
    throw new Error('SVG file is missing a root <svg> element.');
  }
  if (SVG_DOCTYPE_ENTITY_PATTERN.test(withoutBom)) {
    throw new Error('SVG file contains disallowed DOCTYPE or ENTITY declarations.');
  }
  if (
    SVG_FORBIDDEN_TAG_PATTERN.test(withoutBom)
    || SVG_EVENT_HANDLER_PATTERN.test(withoutBom)
    || SVG_XML_STYLESHEET_PATTERN.test(withoutBom)
  ) {
    throw new Error('SVG file contains disallowed script or embedded HTML content.');
  }

  const decoded = decodeXmlEntities(withoutBom);
  const compactDecoded = stripAsciiControlAndWhitespace(decoded).toLowerCase();
  if (
    compactDecoded.includes('javascript:')
    || compactDecoded.includes('vbscript:')
    || compactDecoded.includes('data:text/html')
    || compactDecoded.includes('data:image/svg+xml')
    || compactDecoded.includes('data:application/xhtml+xml')
  ) {
    throw new Error('SVG file contains disallowed script or active URI content.');
  }

  if (hasDisallowedSvgCssUrl(withoutBom) || hasDisallowedSvgCssUrl(decoded)) {
    throw new Error('SVG file contains disallowed external or active url() references.');
  }

  for (const match of withoutBom.matchAll(SVG_HREF_ATTR_PATTERN)) {
    let rawHref = '';
    if (match[1] !== undefined) {
      rawHref = match[1];
    } else if (match[2] !== undefined) {
      rawHref = match[2];
    } else if (match[3] !== undefined) {
      rawHref = match[3];
    }
    const decodedHref = decodeXmlEntities(rawHref).trim();
    if (!SVG_LOCAL_HREF_PATTERN.test(decodedHref)) {
      throw new Error('SVG file contains disallowed external or active href references.');
    }
  }
}

function validateDxfText(dxfText: string): void {
  const lines = dxfText.split(/\r?\n/);
  let sectionLineIndex = -1;
  let eofLineIndex = -1;
  for (const [index, rawLine] of lines.entries()) {
    const trimmed = rawLine.trim().toUpperCase();
    if (trimmed === 'SECTION' && sectionLineIndex === -1) {
      sectionLineIndex = index;
    } else if (trimmed === 'EOF') {
      eofLineIndex = index;
    }
  }
  if (sectionLineIndex === -1 || eofLineIndex <= sectionLineIndex) {
    throw new Error('DXF file is missing required SECTION/EOF markers.');
  }
}

function parseNonNegativeInt(token: string, errorMessage: string): number {
  if (!NON_NEGATIVE_INT_PATTERN.test(token)) {
    throw new Error(errorMessage);
  }
  const value = Number(token);
  if (!Number.isSafeInteger(value)) {
    throw new Error(errorMessage);
  }
  return value;
}

function buildStlAssetResult(
  originalFilename: string,
  sourceFormat: string,
  buffer: ArrayBuffer,
  metrics: BinaryStlMetrics,
): AssetConversionResult {
  return {
    kind: 'asset',
    originalFilename,
    sourceFormat,
    storedFormat: 'stl',
    blob: new Blob([buffer], { type: 'model/stl' }),
    uploadFilename: replaceExtensionWithStl(originalFilename),
    triangleCount: metrics.triangleCount,
    sizeX: metrics.sizeX,
    sizeY: metrics.sizeY,
    sizeZ: metrics.sizeZ,
    bboxMin: metrics.bboxMin,
    bboxMax: metrics.bboxMax,
    supportsTransform: true,
    canDownloadStl: true,
  };
}

function validateAndInspectOffText(offText: string): BinaryStlMetrics {
  const cleanLines: string[] = [];
  for (const rawLine of offText.split(/\r?\n/)) {
    const hashIndex = rawLine.indexOf('#');
    const withoutComment = hashIndex >= 0 ? rawLine.slice(0, hashIndex) : rawLine;
    const trimmed = withoutComment.trim();
    if (trimmed.length > 0) {
      cleanLines.push(trimmed);
    }
  }

  if (cleanLines.length === 0) {
    throw new Error('OFF file is incomplete or empty.');
  }

  const headerTokens = cleanLines[0].split(/\s+/);
  if (!ALLOWED_OFF_HEADERS.has(headerTokens[0])) {
    throw new Error('OFF file must start with a valid OFF header.');
  }

  let countTokens: string[];
  let dataStartLine: number;
  if (headerTokens.length === 1) {
    if (cleanLines.length < 2) {
      throw new Error('OFF header is missing vertex, face, and edge counts.');
    }
    countTokens = cleanLines[1].split(/\s+/);
    dataStartLine = 2;
  } else if (headerTokens.length === 4) {
    countTokens = [headerTokens[1], headerTokens[2], headerTokens[3]];
    dataStartLine = 1;
  } else {
    throw new Error('OFF file has an invalid header.');
  }

  if (countTokens.length !== 3) {
    throw new Error('OFF header must specify vertex, face, and edge counts.');
  }

  const vertexCount = parseNonNegativeInt(countTokens[0], 'OFF header has invalid vertex count.');
  const faceCount = parseNonNegativeInt(countTokens[1], 'OFF header has invalid face count.');
  parseNonNegativeInt(countTokens[2], 'OFF header has invalid edge count.');

  if (vertexCount < 3 || vertexCount > MAX_OFF_VERTICES) {
    throw new Error(`OFF vertex count must be between 3 and ${MAX_OFF_VERTICES}.`);
  }
  if (faceCount < 1 || faceCount > MAX_STL_TRIANGLES) {
    throw new Error(`OFF face count must be between 1 and ${MAX_STL_TRIANGLES}.`);
  }
  if (cleanLines.length !== dataStartLine + vertexCount + faceCount) {
    throw new Error('OFF file line count does not match declared vertex and face counts.');
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  let lineIndex = dataStartLine;
  const vertexEndLine = lineIndex + vertexCount;
  while (lineIndex < vertexEndLine) {
    const parts = cleanLines[lineIndex].split(/\s+/);
    if (parts.length < 3) {
      throw new Error('OFF file contains a malformed vertex line.');
    }
    const vx = Number(parts[0]);
    const vy = Number(parts[1]);
    const vz = Number(parts[2]);
    if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) {
      throw new Error('OFF file contains non-finite vertex coordinates.');
    }
    if (vx < minX) {
      minX = vx;
    }
    if (vy < minY) {
      minY = vy;
    }
    if (vz < minZ) {
      minZ = vz;
    }
    if (vx > maxX) {
      maxX = vx;
    }
    if (vy > maxY) {
      maxY = vy;
    }
    if (vz > maxZ) {
      maxZ = vz;
    }
    lineIndex += 1;
  }

  let triangleCount = 0;
  const faceEndLine = vertexEndLine + faceCount;
  while (lineIndex < faceEndLine) {
    const parts = cleanLines[lineIndex].split(/\s+/);
    if (parts.length < 4) {
      throw new Error('OFF file contains a malformed face line.');
    }
    const faceVertexCount = parseNonNegativeInt(parts[0], 'OFF file contains a malformed face line.');
    if (faceVertexCount < 3 || parts.length < faceVertexCount + 1) {
      throw new Error('OFF file contains a malformed face line.');
    }
    let idxPos = 1;
    while (idxPos <= faceVertexCount) {
      const vertexIndex = parseNonNegativeInt(
        parts[idxPos],
        'OFF file contains an invalid vertex index.',
      );
      if (vertexIndex >= vertexCount) {
        throw new Error('OFF file contains an out-of-range vertex index.');
      }
      idxPos += 1;
    }
    triangleCount += faceVertexCount - 2;
    if (triangleCount > MAX_STL_TRIANGLES) {
      throw new Error(`OFF file triangle count exceeds ${MAX_STL_TRIANGLES} triangles.`);
    }
    lineIndex += 1;
  }

  const sizeX = maxX - minX;
  const sizeY = maxY - minY;
  const sizeZ = maxZ - minZ;
  if (!Number.isFinite(sizeX) || !Number.isFinite(sizeY) || !Number.isFinite(sizeZ)) {
    throw new Error('OFF mesh bounds exceed finite limits.');
  }

  return {
    triangleCount,
    sizeX,
    sizeY,
    sizeZ,
    bboxMin: [minX, minY, minZ],
    bboxMax: [maxX, maxY, maxZ],
  };
}

export const CAD_FILE_ACCEPT =
  '.scad,.stl,.obj,.ply,.3mf,.glb,.gltf,.amf,.dae,.off,.svg,.dxf,.step,.stp,.iges,.igs,.brep';

export interface CadImportTransform {
  scaleFactor: number;
  rotateYUpToZUp: boolean;
  centerOnBuildPlate: boolean;
}

export type CadConversionResult = ScadConversionResult | AssetConversionResult;

export function hasCadDimensions(sizeX: number, sizeY: number, sizeZ: number): boolean {
  return sizeX > 0 || sizeY > 0 || sizeZ > 0;
}

export function formatCadDimensions(sizeX: number, sizeY: number, sizeZ: number): string {
  return `${formatDimensionValue(sizeX)} × ${formatDimensionValue(sizeY)} × ${formatDimensionValue(sizeZ)} mm`;
}

export function formatCadConversionBadge(sourceFormat: string, storedFormat: string): string {
  const src = sourceFormat.trim().toUpperCase();
  const dst = storedFormat.trim().toUpperCase();
  if (src === dst) {
    return dst;
  }
  return `${src} → ${dst}`;
}

/**
 * Cancels any active B-Rep worker job, terminates the OCCT Web Worker to free
 * WASM memory, and disposes any cached parsed mesh.
 */
export function cancelCadConversion(): void {
  clearCachedParsedMesh();
  terminateOcctWorker('CAD conversion cancelled.');
}

/**
 * Extracts and validates the lowercase CAD file extension from a filename.
 */
export function detectCadFormat(filename: string): string {
  const trimmed = filename.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === trimmed.length - 1) {
    throw new Error('File must have a supported CAD extension (e.g. .stl, .step, .obj, .svg).');
  }
  const extension = trimmed.slice(lastDot + 1).toLowerCase();
  if (!SUPPORTED_FORMATS.has(extension)) {
    throw new Error(
      `Unsupported CAD format ".${extension}". Supported formats: ${CAD_FILE_ACCEPT.replace(/,/g, ', ')}.`,
    );
  }
  return extension;
}

export function isMeshOrBrepFormat(sourceFormat: string): boolean {
  return MESH_OR_BREP_FORMATS.has(sourceFormat.trim().toLowerCase());
}

export function is2dCadFormat(sourceFormat: string): boolean {
  return CAD_2D_FORMATS.has(sourceFormat.trim().toLowerCase());
}

/**
 * Converts a user-selected CAD, 3D mesh, 2D vector, or OpenSCAD file in the
 * browser. B-Rep and 3D mesh formats are transformed and normalized to binary
 * STL (caching the parsed geometry per File so transform toggles skip
 * re-parsing/re-triangulation); .scad is returned as UTF-8 source;
 * .svg/.dxf/.off are validated as native OpenSCAD assets.
 */
export async function convertCadFile(
  file: File,
  transform: CadImportTransform,
  onProgress: (status: string) => void,
): Promise<CadConversionResult> {
  const originalFilename = file.name.trim();
  const sourceFormat = detectCadFormat(originalFilename);
  if (file.size === 0) {
    throw new Error('Selected CAD file is empty.');
  }

  if (sourceFormat === 'scad') {
    onProgress('Reading OpenSCAD source...');
    const scadCode = await readUtf8Text(file, MAX_SCAD_BYTES, 'OpenSCAD file');
    if (scadCode.trim().length === 0) {
      throw new Error('OpenSCAD file is empty.');
    }
    return {
      kind: 'scad',
      originalFilename,
      sourceFormat: 'scad',
      scadCode,
    };
  }

  if (isMeshOrBrepFormat(sourceFormat)) {
    if (
      cachedParsedMesh !== null &&
      cachedParsedMesh.file === file &&
      cachedParsedMesh.sourceFormat === sourceFormat
    ) {
      onProgress('Updating mesh transform...');
      const { buffer, metrics } = applyTransformAndExportStl(cachedParsedMesh.object, transform);
      return buildStlAssetResult(originalFilename, sourceFormat, buffer, metrics);
    }

    clearCachedParsedMesh();
    const brepFormat = mapBrepFormat(sourceFormat);
    let parsedObject: THREE.Object3D;
    if (brepFormat !== null) {
      onProgress(`Triangulating ${sourceFormat.toUpperCase()} geometry in browser...`);
      const rawBuffer = await readBinaryBuffer(file, `${sourceFormat.toUpperCase()} file`);
      const occtMeshes = await triangulateBrepInWorker(brepFormat, rawBuffer);
      parsedObject = buildGroupFromOcctMeshes(occtMeshes);
    } else {
      parsedObject = await parseMeshObject(file, sourceFormat, onProgress);
    }

    try {
      onProgress('Normalizing mesh to binary STL...');
      const { buffer, metrics } = applyTransformAndExportStl(parsedObject, transform);
      cachedParsedMesh = { file, sourceFormat, object: parsedObject };
      return buildStlAssetResult(originalFilename, sourceFormat, buffer, metrics);
    } catch (caught) {
      disposeObject3D(parsedObject);
      throw caught;
    }
  }

  if (sourceFormat === 'svg') {
    onProgress('Validating SVG vector...');
    const svgText = await readUtf8Text(file, MAX_ASSET_BYTES, 'SVG file');
    validateSvgText(svgText);
    return {
      kind: 'asset',
      originalFilename,
      sourceFormat: 'svg',
      storedFormat: 'svg',
      blob: new Blob([svgText], { type: 'image/svg+xml' }),
      uploadFilename: originalFilename,
      triangleCount: 0,
      sizeX: 0,
      sizeY: 0,
      sizeZ: 0,
      bboxMin: [0, 0, 0],
      bboxMax: [0, 0, 0],
      supportsTransform: false,
      canDownloadStl: false,
    };
  }

  if (sourceFormat === 'dxf') {
    onProgress('Validating DXF drawing...');
    const dxfText = await readUtf8Text(file, MAX_ASSET_BYTES, 'DXF file');
    validateDxfText(dxfText);
    return {
      kind: 'asset',
      originalFilename,
      sourceFormat: 'dxf',
      storedFormat: 'dxf',
      blob: new Blob([dxfText], { type: 'application/dxf' }),
      uploadFilename: originalFilename,
      triangleCount: 0,
      sizeX: 0,
      sizeY: 0,
      sizeZ: 0,
      bboxMin: [0, 0, 0],
      bboxMax: [0, 0, 0],
      supportsTransform: false,
      canDownloadStl: false,
    };
  }

  onProgress('Validating OFF mesh...');
  const offText = await readUtf8Text(file, MAX_ASSET_BYTES, 'OFF file');
  const metrics = validateAndInspectOffText(offText);
  return {
    kind: 'asset',
    originalFilename,
    sourceFormat: 'off',
    storedFormat: 'off',
    blob: new Blob([offText], { type: 'text/plain' }),
    uploadFilename: originalFilename,
    triangleCount: metrics.triangleCount,
    sizeX: metrics.sizeX,
    sizeY: metrics.sizeY,
    sizeZ: metrics.sizeZ,
    bboxMin: metrics.bboxMin,
    bboxMax: metrics.bboxMax,
    supportsTransform: false,
    canDownloadStl: false,
  };
}

/**
 * Generates clean, editable starter OpenSCAD code referencing an uploaded
 * `cad_<id>.<ext>` asset.
 */
export function generateCadImportScad(
  asset: CadScadAssetInput,
  options: CadScadOptions,
): string {
  const filenameMatch = ALLOWED_CAD_FILENAME_PATTERN.exec(asset.filename);
  if (filenameMatch === null) {
    throw new Error(`Invalid CAD asset filename: ${asset.filename}`);
  }
  const cadAssetId = Number(filenameMatch[1]);
  if (!Number.isSafeInteger(cadAssetId) || cadAssetId < 1 || cadAssetId > MAX_CAD_ASSET_ID) {
    throw new Error(`CAD asset ID is out of range: ${asset.filename}`);
  }
  if (!asset.filename.endsWith(`.${asset.storedFormat}`)) {
    throw new Error(
      `CAD asset filename "${asset.filename}" does not match storedFormat "${asset.storedFormat}".`,
    );
  }

  const safeOriginalName = sanitizeScadComment(asset.originalFilename);
  const label = safeOriginalName.length > 0 ? safeOriginalName : asset.filename;

  switch (asset.storedFormat) {
    case 'stl':
    case 'off': {
      const lines = [
        `// Imported CAD model: ${label}`,
        'scale_factor = 1.0;',
        '',
        'scale([scale_factor, scale_factor, scale_factor])',
        `  import("${asset.filename}");`,
      ];
      return `${lines.join('\n')}\n`;
    }
    case 'svg': {
      if (
        !Number.isFinite(options.extrudeHeightMm) ||
        options.extrudeHeightMm <= 0 ||
        Number(formatScadNumber(options.extrudeHeightMm)) <= 0
      ) {
        throw new Error('extrudeHeightMm must be a positive number.');
      }
      if (
        !Number.isFinite(options.svgDpi) ||
        options.svgDpi <= 0 ||
        Number(formatScadNumber(options.svgDpi)) <= 0
      ) {
        throw new Error('svgDpi must be a positive number.');
      }
      const centerLiteral = options.center2d ? 'true' : 'false';
      const lines = [
        `// Imported SVG vector: ${label}`,
        `extrude_height = ${formatScadNumber(options.extrudeHeightMm)};`,
        `svg_dpi = ${formatScadNumber(options.svgDpi)};`,
        '',
        'linear_extrude(height = extrude_height)',
        `  import("${asset.filename}", dpi = svg_dpi, center = ${centerLiteral});`,
      ];
      return `${lines.join('\n')}\n`;
    }
    case 'dxf': {
      if (
        !Number.isFinite(options.extrudeHeightMm) ||
        options.extrudeHeightMm <= 0 ||
        Number(formatScadNumber(options.extrudeHeightMm)) <= 0
      ) {
        throw new Error('extrudeHeightMm must be a positive number.');
      }
      const centerLiteral = options.center2d ? 'true' : 'false';
      const lines = [
        `// Imported DXF drawing: ${label}`,
        `extrude_height = ${formatScadNumber(options.extrudeHeightMm)};`,
        '',
        'linear_extrude(height = extrude_height)',
        `  import("${asset.filename}", center = ${centerLiteral});`,
      ];
      return `${lines.join('\n')}\n`;
    }
  }
}
