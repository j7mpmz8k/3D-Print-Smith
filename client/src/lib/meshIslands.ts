// Connected-component ("island") analyzer and binary STL island-removal
// exporter for Three.js BufferGeometries. Uses 0.001 mm vertex quantization
// with iterative Union-Find so watertight STL triangles sharing coordinates
// group reliably without recursion. Zero React imports.

import * as THREE from 'three';

const VERTEX_QUANTIZE_SCALE = 1000;
const STL_HEADER_BYTES = 84;
const STL_TRIANGLE_BYTES = 50;
const STL_HEADER_LABEL = 'PrintSmith binary STL';

interface TriangleAccess {
  positionAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  indexAttr: THREE.BufferAttribute | null;
  vertexCount: number;
  triangleCount: number;
}

function getTriangleAccess(geometry: THREE.BufferGeometry): TriangleAccess | null {
  const positionAttr = geometry.getAttribute('position');
  if (positionAttr === undefined || positionAttr.count < 3) {
    return null;
  }

  const indexAttr = geometry.getIndex();
  const vertexCount = positionAttr.count;
  const triangleCount =
    indexAttr !== null ? Math.floor(indexAttr.count / 3) : Math.floor(vertexCount / 3);

  if (triangleCount < 1) {
    return null;
  }

  return {
    positionAttr,
    indexAttr,
    vertexCount,
    triangleCount,
  };
}

interface TriangleVertices {
  x0: number;
  y0: number;
  z0: number;
  x1: number;
  y1: number;
  z1: number;
  x2: number;
  y2: number;
  z2: number;
}

function readFiniteTriangle(access: TriangleAccess, triIndex: number): TriangleVertices | null {
  const { positionAttr, indexAttr, vertexCount } = access;
  const base = triIndex * 3;
  const i0 = indexAttr !== null ? indexAttr.getX(base) : base;
  const i1 = indexAttr !== null ? indexAttr.getX(base + 1) : base + 1;
  const i2 = indexAttr !== null ? indexAttr.getX(base + 2) : base + 2;

  if (
    i0 < 0
    || i0 >= vertexCount
    || i1 < 0
    || i1 >= vertexCount
    || i2 < 0
    || i2 >= vertexCount
  ) {
    return null;
  }

  const x0 = positionAttr.getX(i0);
  const y0 = positionAttr.getY(i0);
  const z0 = positionAttr.getZ(i0);
  const x1 = positionAttr.getX(i1);
  const y1 = positionAttr.getY(i1);
  const z1 = positionAttr.getZ(i1);
  const x2 = positionAttr.getX(i2);
  const y2 = positionAttr.getY(i2);
  const z2 = positionAttr.getZ(i2);

  if (
    !Number.isFinite(x0)
    || !Number.isFinite(y0)
    || !Number.isFinite(z0)
    || !Number.isFinite(x1)
    || !Number.isFinite(y1)
    || !Number.isFinite(z1)
    || !Number.isFinite(x2)
    || !Number.isFinite(y2)
    || !Number.isFinite(z2)
  ) {
    return null;
  }

  return { x0, y0, z0, x1, y1, z1, x2, y2, z2 };
}

function quantizeCoord(coord: number): number {
  const rounded = Math.round(coord * VERTEX_QUANTIZE_SCALE);
  if (rounded === 0) {
    return 0;
  }
  return rounded;
}

function makeVertexKey(x: number, y: number, z: number): string {
  return `${quantizeCoord(x)},${quantizeCoord(y)},${quantizeCoord(z)}`;
}

function findRoot(parent: Int32Array, start: number): number {
  let root = start;
  while (parent[root] !== root) {
    root = parent[root];
  }
  let current = start;
  while (current !== root) {
    const next = parent[current];
    parent[current] = root;
    current = next;
  }
  return root;
}

function unionSets(parent: Int32Array, rank: Uint8Array, a: number, b: number): void {
  const rootA = findRoot(parent, a);
  const rootB = findRoot(parent, b);
  if (rootA === rootB) {
    return;
  }
  if (rank[rootA] < rank[rootB]) {
    parent[rootA] = rootB;
  } else if (rank[rootA] > rank[rootB]) {
    parent[rootB] = rootA;
  } else {
    parent[rootB] = rootA;
    rank[rootA] += 1;
  }
}

function linkTriangleVertex(
  vertexFirstTriangle: Map<string, number>,
  parent: Int32Array,
  rank: Uint8Array,
  key: string,
  triIndex: number,
): void {
  const existing = vertexFirstTriangle.get(key);
  if (existing === undefined) {
    vertexFirstTriangle.set(key, triIndex);
  } else {
    unionSets(parent, rank, triIndex, existing);
  }
}

function writeHeaderLabel(bytes: Uint8Array): void {
  let index = 0;
  while (index < STL_HEADER_LABEL.length && index < 80) {
    bytes[index] = STL_HEADER_LABEL.charCodeAt(index);
    index += 1;
  }
}

export interface MeshIslandAnalysis {
  islandCount: number;
  triangleIslandIds: Int32Array;
  islandTriangleCounts: number[];
}

/**
 * Partitions triangles of a BufferGeometry into connected solid components
 * ("islands") by matching vertices quantized to 0.001 mm precision.
 */
export function analyzeMeshIslands(geometry: THREE.BufferGeometry): MeshIslandAnalysis {
  const access = getTriangleAccess(geometry);
  if (access === null) {
    return {
      islandCount: 0,
      triangleIslandIds: new Int32Array(0),
      islandTriangleCounts: [],
    };
  }

  const { triangleCount } = access;
  const parent = new Int32Array(triangleCount);
  const rank = new Uint8Array(triangleCount);
  const validTriangle = new Uint8Array(triangleCount);
  let initIndex = 0;
  while (initIndex < triangleCount) {
    parent[initIndex] = initIndex;
    initIndex += 1;
  }

  const vertexFirstTriangle = new Map<string, number>();

  let triIndex = 0;
  while (triIndex < triangleCount) {
    const tri = readFiniteTriangle(access, triIndex);
    if (tri !== null) {
      validTriangle[triIndex] = 1;
      const k0 = makeVertexKey(tri.x0, tri.y0, tri.z0);
      const k1 = makeVertexKey(tri.x1, tri.y1, tri.z1);
      const k2 = makeVertexKey(tri.x2, tri.y2, tri.z2);

      linkTriangleVertex(vertexFirstTriangle, parent, rank, k0, triIndex);
      linkTriangleVertex(vertexFirstTriangle, parent, rank, k1, triIndex);
      linkTriangleVertex(vertexFirstTriangle, parent, rank, k2, triIndex);
    }

    triIndex += 1;
  }

  const rootToIsland = new Map<number, number>();
  const triangleIslandIds = new Int32Array(triangleCount);
  triangleIslandIds.fill(-1);
  const islandTriangleCounts: number[] = [];

  let assignIndex = 0;
  while (assignIndex < triangleCount) {
    if (validTriangle[assignIndex] === 1) {
      const root = findRoot(parent, assignIndex);
      let islandId = rootToIsland.get(root);
      if (islandId === undefined) {
        islandId = islandTriangleCounts.length;
        rootToIsland.set(root, islandId);
        islandTriangleCounts.push(0);
      }
      triangleIslandIds[assignIndex] = islandId;
      islandTriangleCounts[islandId] += 1;
    }
    assignIndex += 1;
  }

  return {
    islandCount: islandTriangleCounts.length,
    triangleIslandIds,
    islandTriangleCounts,
  };
}

/**
 * Writes all triangles except those belonging to `excludedIslandId` directly
 * into a canonical binary STL ArrayBuffer (`84 + keptTriangles * 50` bytes).
 * Rejects single-island geometries or out-of-range island indices.
 */
export function exportGeometryWithoutIsland(
  geometry: THREE.BufferGeometry,
  excludedIslandId: number,
): ArrayBuffer {
  const access = getTriangleAccess(geometry);
  if (access === null) {
    throw new Error('Cannot remove island from an empty mesh.');
  }

  const analysis = analyzeMeshIslands(geometry);
  if (analysis.islandCount <= 1) {
    throw new Error('Cannot remove island from a single-solid model.');
  }
  if (
    !Number.isInteger(excludedIslandId)
    || excludedIslandId < 0
    || excludedIslandId >= analysis.islandCount
  ) {
    throw new Error('Selected island index is out of range.');
  }

  const { triangleCount } = access;
  const survivingTriangles: TriangleVertices[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  let triIndex = 0;
  while (triIndex < triangleCount) {
    const islandId = analysis.triangleIslandIds[triIndex];
    if (islandId >= 0 && islandId !== excludedIslandId) {
      const tri = readFiniteTriangle(access, triIndex);
      if (tri !== null) {
        survivingTriangles.push(tri);
        minX = Math.min(minX, tri.x0, tri.x1, tri.x2);
        minY = Math.min(minY, tri.y0, tri.y1, tri.y2);
        minZ = Math.min(minZ, tri.z0, tri.z1, tri.z2);
        maxX = Math.max(maxX, tri.x0, tri.x1, tri.x2);
        maxY = Math.max(maxY, tri.y0, tri.y1, tri.y2);
        maxZ = Math.max(maxZ, tri.z0, tri.z1, tri.z2);
      }
    }
    triIndex += 1;
  }

  if (survivingTriangles.length < 1) {
    throw new Error('Cannot remove the last remaining geometry.');
  }

  const sizeX = maxX - minX;
  const sizeY = maxY - minY;
  const sizeZ = maxZ - minZ;
  if (!(sizeX > 0 || sizeY > 0 || sizeZ > 0)) {
    throw new Error('Remaining geometry has zero spatial extent and cannot be exported.');
  }

  const buffer = new ArrayBuffer(STL_HEADER_BYTES + survivingTriangles.length * STL_TRIANGLE_BYTES);
  writeHeaderLabel(new Uint8Array(buffer));
  const view = new DataView(buffer);
  view.setUint32(80, survivingTriangles.length, true);

  let writeOffset = STL_HEADER_BYTES;
  for (const tri of survivingTriangles) {
    const ux = tri.x1 - tri.x0;
    const uy = tri.y1 - tri.y0;
    const uz = tri.z1 - tri.z0;
    const vx = tri.x2 - tri.x0;
    const vy = tri.y2 - tri.y0;
    const vz = tri.z2 - tri.z0;

    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (len > 0 && Number.isFinite(len)) {
      nx /= len;
      ny /= len;
      nz /= len;
    } else {
      nx = 0;
      ny = 0;
      nz = 0;
    }

    view.setFloat32(writeOffset, nx, true);
    view.setFloat32(writeOffset + 4, ny, true);
    view.setFloat32(writeOffset + 8, nz, true);

    view.setFloat32(writeOffset + 12, tri.x0, true);
    view.setFloat32(writeOffset + 16, tri.y0, true);
    view.setFloat32(writeOffset + 20, tri.z0, true);

    view.setFloat32(writeOffset + 24, tri.x1, true);
    view.setFloat32(writeOffset + 28, tri.y1, true);
    view.setFloat32(writeOffset + 32, tri.z1, true);

    view.setFloat32(writeOffset + 36, tri.x2, true);
    view.setFloat32(writeOffset + 40, tri.y2, true);
    view.setFloat32(writeOffset + 44, tri.z2, true);

    view.setUint16(writeOffset + 48, 0, true);
    writeOffset += STL_TRIANGLE_BYTES;
  }

  return buffer;
}

/**
 * Builds a standalone non-indexed BufferGeometry containing only the triangles
 * belonging to `targetIslandId`, suitable for rendering a hover highlight mesh
 * in the 3D viewport.
 */
export function buildIslandHighlightGeometry(
  geometry: THREE.BufferGeometry,
  targetIslandId: number,
  analysis: MeshIslandAnalysis,
): THREE.BufferGeometry {
  const highlight = new THREE.BufferGeometry();
  const access = getTriangleAccess(geometry);
  if (
    access === null
    || !Number.isInteger(targetIslandId)
    || targetIslandId < 0
    || targetIslandId >= analysis.islandCount
  ) {
    return highlight;
  }

  const targetCount = analysis.islandTriangleCounts[targetIslandId];
  if (targetCount < 1) {
    return highlight;
  }

  const { triangleCount } = access;
  const positions = new Float32Array(targetCount * 9);
  let writeFloat = 0;

  let triIndex = 0;
  while (triIndex < triangleCount && triIndex < analysis.triangleIslandIds.length) {
    if (analysis.triangleIslandIds[triIndex] === targetIslandId) {
      const tri = readFiniteTriangle(access, triIndex);
      if (tri !== null) {
        positions[writeFloat] = tri.x0;
        positions[writeFloat + 1] = tri.y0;
        positions[writeFloat + 2] = tri.z0;

        positions[writeFloat + 3] = tri.x1;
        positions[writeFloat + 4] = tri.y1;
        positions[writeFloat + 5] = tri.z1;

        positions[writeFloat + 6] = tri.x2;
        positions[writeFloat + 7] = tri.y2;
        positions[writeFloat + 8] = tri.z2;
        writeFloat += 9;
      }
    }

    triIndex += 1;
  }

  const packed = writeFloat === positions.length ? positions : positions.slice(0, writeFloat);
  highlight.setAttribute('position', new THREE.BufferAttribute(packed, 3));
  highlight.computeVertexNormals();
  highlight.computeBoundingBox();
  highlight.computeBoundingSphere();
  return highlight;
}
