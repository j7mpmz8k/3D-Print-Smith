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

  const { positionAttr, indexAttr, vertexCount, triangleCount } = access;
  const parent = new Int32Array(triangleCount);
  const rank = new Uint8Array(triangleCount);
  let initIndex = 0;
  while (initIndex < triangleCount) {
    parent[initIndex] = initIndex;
    initIndex += 1;
  }

  const vertexFirstTriangle = new Map<string, number>();

  let triIndex = 0;
  while (triIndex < triangleCount) {
    const base = triIndex * 3;
    const i0 = indexAttr !== null ? indexAttr.getX(base) : base;
    const i1 = indexAttr !== null ? indexAttr.getX(base + 1) : base + 1;
    const i2 = indexAttr !== null ? indexAttr.getX(base + 2) : base + 2;

    if (
      i0 >= 0
      && i0 < vertexCount
      && i1 >= 0
      && i1 < vertexCount
      && i2 >= 0
      && i2 < vertexCount
    ) {
      const k0 = makeVertexKey(
        positionAttr.getX(i0),
        positionAttr.getY(i0),
        positionAttr.getZ(i0),
      );
      const k1 = makeVertexKey(
        positionAttr.getX(i1),
        positionAttr.getY(i1),
        positionAttr.getZ(i1),
      );
      const k2 = makeVertexKey(
        positionAttr.getX(i2),
        positionAttr.getY(i2),
        positionAttr.getZ(i2),
      );

      linkTriangleVertex(vertexFirstTriangle, parent, rank, k0, triIndex);
      linkTriangleVertex(vertexFirstTriangle, parent, rank, k1, triIndex);
      linkTriangleVertex(vertexFirstTriangle, parent, rank, k2, triIndex);
    }

    triIndex += 1;
  }

  const rootToIsland = new Map<number, number>();
  const triangleIslandIds = new Int32Array(triangleCount);
  const islandTriangleCounts: number[] = [];

  let assignIndex = 0;
  while (assignIndex < triangleCount) {
    const root = findRoot(parent, assignIndex);
    let islandId = rootToIsland.get(root);
    if (islandId === undefined) {
      islandId = islandTriangleCounts.length;
      rootToIsland.set(root, islandId);
      islandTriangleCounts.push(0);
    }
    triangleIslandIds[assignIndex] = islandId;
    islandTriangleCounts[islandId] += 1;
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

  const { positionAttr, indexAttr, vertexCount, triangleCount } = access;
  const keptTriangles = triangleCount - analysis.islandTriangleCounts[excludedIslandId];
  if (keptTriangles < 1) {
    throw new Error('Cannot remove the last remaining geometry.');
  }

  const buffer = new ArrayBuffer(STL_HEADER_BYTES + keptTriangles * STL_TRIANGLE_BYTES);
  writeHeaderLabel(new Uint8Array(buffer));
  const view = new DataView(buffer);
  view.setUint32(80, keptTriangles, true);

  let writeOffset = STL_HEADER_BYTES;
  let triIndex = 0;
  while (triIndex < triangleCount) {
    if (analysis.triangleIslandIds[triIndex] !== excludedIslandId) {
      const base = triIndex * 3;
      const i0 = indexAttr !== null ? indexAttr.getX(base) : base;
      const i1 = indexAttr !== null ? indexAttr.getX(base + 1) : base + 1;
      const i2 = indexAttr !== null ? indexAttr.getX(base + 2) : base + 2;

      let x0 = 0;
      let y0 = 0;
      let z0 = 0;
      let x1 = 0;
      let y1 = 0;
      let z1 = 0;
      let x2 = 0;
      let y2 = 0;
      let z2 = 0;

      if (
        i0 >= 0
        && i0 < vertexCount
        && i1 >= 0
        && i1 < vertexCount
        && i2 >= 0
        && i2 < vertexCount
      ) {
        x0 = positionAttr.getX(i0);
        y0 = positionAttr.getY(i0);
        z0 = positionAttr.getZ(i0);
        x1 = positionAttr.getX(i1);
        y1 = positionAttr.getY(i1);
        z1 = positionAttr.getZ(i1);
        x2 = positionAttr.getX(i2);
        y2 = positionAttr.getY(i2);
        z2 = positionAttr.getZ(i2);
      }

      const ux = x1 - x0;
      const uy = y1 - y0;
      const uz = z1 - z0;
      const vx = x2 - x0;
      const vy = y2 - y0;
      const vz = z2 - z0;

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

      view.setFloat32(writeOffset + 12, x0, true);
      view.setFloat32(writeOffset + 16, y0, true);
      view.setFloat32(writeOffset + 20, z0, true);

      view.setFloat32(writeOffset + 24, x1, true);
      view.setFloat32(writeOffset + 28, y1, true);
      view.setFloat32(writeOffset + 32, z1, true);

      view.setFloat32(writeOffset + 36, x2, true);
      view.setFloat32(writeOffset + 40, y2, true);
      view.setFloat32(writeOffset + 44, z2, true);

      view.setUint16(writeOffset + 48, 0, true);
      writeOffset += STL_TRIANGLE_BYTES;
    }

    triIndex += 1;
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

  const { positionAttr, indexAttr, vertexCount, triangleCount } = access;
  const positions = new Float32Array(targetCount * 9);
  let writeFloat = 0;

  let triIndex = 0;
  while (triIndex < triangleCount && triIndex < analysis.triangleIslandIds.length) {
    if (analysis.triangleIslandIds[triIndex] === targetIslandId) {
      const base = triIndex * 3;
      const i0 = indexAttr !== null ? indexAttr.getX(base) : base;
      const i1 = indexAttr !== null ? indexAttr.getX(base + 1) : base + 1;
      const i2 = indexAttr !== null ? indexAttr.getX(base + 2) : base + 2;

      if (
        i0 >= 0
        && i0 < vertexCount
        && i1 >= 0
        && i1 < vertexCount
        && i2 >= 0
        && i2 < vertexCount
      ) {
        positions[writeFloat] = positionAttr.getX(i0);
        positions[writeFloat + 1] = positionAttr.getY(i0);
        positions[writeFloat + 2] = positionAttr.getZ(i0);

        positions[writeFloat + 3] = positionAttr.getX(i1);
        positions[writeFloat + 4] = positionAttr.getY(i1);
        positions[writeFloat + 5] = positionAttr.getZ(i1);

        positions[writeFloat + 6] = positionAttr.getX(i2);
        positions[writeFloat + 7] = positionAttr.getY(i2);
        positions[writeFloat + 8] = positionAttr.getZ(i2);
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
