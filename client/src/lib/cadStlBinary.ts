// Binary STL serialization, geometry transform-and-export, STL metric inspection,
// and exact ArrayBuffer file reading for CAD conversion. Zero React imports.

import * as THREE from 'three';
import type { CadStoredFormat } from '../api/cadAssetsApi';

interface BinaryStlMeshEntry {
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  index: THREE.BufferAttribute | null;
  matrixWorld: THREE.Matrix4;
  mirrored: boolean;
  triangleCount: number;
}

const CAD_STL_HEADER_LABEL = 'PrintSmith CAD binary STL';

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

export const MAX_ASSET_BYTES = 25 * 1024 * 1024;
export const MAX_RAW_INPUT_BYTES = 50 * 1024 * 1024;
export const MAX_STL_TRIANGLES = 500000;

export interface BinaryStlMetrics {
  triangleCount: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
}

export interface CadImportTransform {
  scaleFactor: number;
  rotateYUpToZUp: boolean;
  centerOnBuildPlate: boolean;
}

export interface AssetConversionResult {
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

export async function readBinaryBuffer(file: File, label: string): Promise<ArrayBuffer> {
  if (file.size > MAX_RAW_INPUT_BYTES) {
    const maxMb = Math.round(MAX_RAW_INPUT_BYTES / (1024 * 1024));
    throw new Error(`${label} exceeds the ${maxMb} MB input size limit.`);
  }
  return toExactArrayBuffer(new Uint8Array(await file.arrayBuffer()));
}

export function applyTransformAndExportStl(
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

export function buildStlAssetResult(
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
