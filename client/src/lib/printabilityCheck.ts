// Pure printability analyzer for centered OpenSCAD Z-up BufferGeometries
// (minZ === 0 on the build plate). Detects steep overhangs (> 45 degrees from
// vertical above the build plate), disconnected floating islands, and
// open/non-manifold edges, and builds a non-indexed highlight BufferGeometry
// for 3D overlay rendering. Zero React imports.

import * as THREE from 'three';
import { analyzeMeshIslands } from './meshIslands';

// Small float32 tolerance (~0.008 deg) prevents exact 45-degree OpenSCAD
// chamfers quantized in binary STL Float32Array from false-positiving while
// preserving detection of steeper (> 45 deg) overhangs.
const OVERHANG_NORMAL_Z_THRESHOLD = -Math.SQRT1_2 - 1e-4;
const BUILD_PLATE_Z_EPSILON = 0.2;
const MIN_NORMAL_LENGTH = 1e-12;
const VERTEX_QUANTIZE_SCALE = 1000;
const WATERTIGHT_VOLUME_EPSILON = 1e-9;

interface TriangleAccess {
  positionAttr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute;
  indexAttr: THREE.BufferAttribute | null;
  vertexCount: number;
  triangleCount: number;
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

interface IslandVolumeStats {
  minZ: number;
  validTriCount: number;
  hasRef: boolean;
  refX: number;
  refY: number;
  refZ: number;
  signedVol6: number;
  edgeBalances: Map<string, number>;
}

interface OverhangCandidate {
  triIndex: number;
  islandId: number;
  unitNz: number;
}

interface EdgeHalfCounts {
  forward: number;
  reverse: number;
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

function recordDirectedEdge(
  edgeBalances: Map<string, number>,
  fromKey: string,
  toKey: string,
): void {
  if (fromKey === toKey) {
    return;
  }
  const isForward = fromKey < toKey;
  const edgeKey = isForward ? `${fromKey}|${toKey}` : `${toKey}|${fromKey}`;
  const current = edgeBalances.get(edgeKey);
  const delta = isForward ? 1 : -1;
  edgeBalances.set(edgeKey, (current === undefined ? 0 : current) + delta);
}

function recordHalfEdgeCounts(
  edgeCounts: Map<string, EdgeHalfCounts>,
  fromKey: string,
  toKey: string,
): void {
  if (fromKey === toKey) {
    return;
  }
  const isForward = fromKey < toKey;
  const edgeKey = isForward ? `${fromKey}|${toKey}` : `${toKey}|${fromKey}`;
  const existing = edgeCounts.get(edgeKey);
  if (existing === undefined) {
    edgeCounts.set(edgeKey, {
      forward: isForward ? 1 : 0,
      reverse: isForward ? 0 : 1,
    });
  } else if (isForward) {
    existing.forward += 1;
  } else {
    existing.reverse += 1;
  }
}

function countOpenEdges(edgeCounts: Map<string, EdgeHalfCounts>): number {
  let openEdgeCount = 0;
  for (const counts of edgeCounts.values()) {
    if (counts.forward !== counts.reverse || counts.forward + counts.reverse !== 2) {
      openEdgeCount += 1;
    }
  }
  return openEdgeCount;
}

function isClosedInvertedIsland(stats: IslandVolumeStats): boolean {
  if (
    stats.validTriCount < 4
    || stats.signedVol6 >= -WATERTIGHT_VOLUME_EPSILON
    || stats.edgeBalances.size === 0
  ) {
    return false;
  }
  for (const balance of stats.edgeBalances.values()) {
    if (balance !== 0) {
      return false;
    }
  }
  return true;
}

export interface MeasurePoint3d {
  x: number;
  y: number;
  z: number;
}

export interface PrintabilityAnalysis {
  overhangTriangleCount: number;
  totalTriangleCount: number;
  overhangPercent: number;
  floatingIslandCount: number;
  overhangTriangleIndices: number[];
  openEdgeCount: number;
  isWatertight: boolean;
}

/**
 * Analyzes a centered Z-up BufferGeometry (build plate at Z = 0) for steep
 * downward overhangs (> 45 deg from vertical with max Z > 0.2 mm),
 * disconnected floating islands (island minZ > 0.2 mm), and watertight
 * manifold edge topology.
 */
export function analyzePrintability(geometry: THREE.BufferGeometry): PrintabilityAnalysis {
  const access = getTriangleAccess(geometry);
  if (access === null) {
    return {
      overhangTriangleCount: 0,
      totalTriangleCount: 0,
      overhangPercent: 0,
      floatingIslandCount: 0,
      overhangTriangleIndices: [],
      openEdgeCount: 0,
      isWatertight: false,
    };
  }

  const islandAnalysis = analyzeMeshIslands(geometry);
  const islandStats: IslandVolumeStats[] = [];
  let islandIdx = 0;
  while (islandIdx < islandAnalysis.islandCount) {
    islandStats.push({
      minZ: Infinity,
      validTriCount: 0,
      hasRef: false,
      refX: 0,
      refY: 0,
      refZ: 0,
      signedVol6: 0,
      edgeBalances: new Map<string, number>(),
    });
    islandIdx += 1;
  }

  const candidates: OverhangCandidate[] = [];
  const meshEdges = new Map<string, EdgeHalfCounts>();
  let totalTriangleCount = 0;
  let triIndex = 0;
  while (triIndex < access.triangleCount) {
    const tri = readFiniteTriangle(access, triIndex);
    if (tri !== null) {
      const ux = tri.x1 - tri.x0;
      const uy = tri.y1 - tri.y0;
      const uz = tri.z1 - tri.z0;
      const vx = tri.x2 - tri.x0;
      const vy = tri.y2 - tri.y0;
      const vz = tri.z2 - tri.z0;

      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const len = Math.sqrt(nx * nx + ny * ny + nz * nz);

      if (len > MIN_NORMAL_LENGTH && Number.isFinite(len)) {
        const k0 = makeVertexKey(tri.x0, tri.y0, tri.z0);
        const k1 = makeVertexKey(tri.x1, tri.y1, tri.z1);
        const k2 = makeVertexKey(tri.x2, tri.y2, tri.z2);
        recordHalfEdgeCounts(meshEdges, k0, k1);
        recordHalfEdgeCounts(meshEdges, k1, k2);
        recordHalfEdgeCounts(meshEdges, k2, k0);

        let islandId = -1;
        if (triIndex < islandAnalysis.triangleIslandIds.length) {
          islandId = islandAnalysis.triangleIslandIds[triIndex];
          if (islandId >= 0) {
            const stats = islandStats[islandId];
            const minTriZ = Math.min(tri.z0, tri.z1, tri.z2);
            if (minTriZ < stats.minZ) {
              stats.minZ = minTriZ;
            }
            if (!stats.hasRef) {
              stats.hasRef = true;
              stats.refX = tri.x0;
              stats.refY = tri.y0;
              stats.refZ = tri.z0;
            }
            const ax = tri.x0 - stats.refX;
            const ay = tri.y0 - stats.refY;
            const az = tri.z0 - stats.refZ;
            const bx = tri.x1 - stats.refX;
            const by = tri.y1 - stats.refY;
            const bz = tri.z1 - stats.refZ;
            const cx = tri.x2 - stats.refX;
            const cy = tri.y2 - stats.refY;
            const cz = tri.z2 - stats.refZ;
            stats.signedVol6 +=
              ax * (by * cz - bz * cy)
              + ay * (bz * cx - bx * cz)
              + az * (bx * cy - by * cx);
            stats.validTriCount += 1;

            recordDirectedEdge(stats.edgeBalances, k0, k1);
            recordDirectedEdge(stats.edgeBalances, k1, k2);
            recordDirectedEdge(stats.edgeBalances, k2, k0);
          }
        }

        totalTriangleCount += 1;
        const unitNz = nz / len;
        const maxTriZ = Math.max(tri.z0, tri.z1, tri.z2);
        if (
          maxTriZ > BUILD_PLATE_Z_EPSILON
          && (unitNz < OVERHANG_NORMAL_Z_THRESHOLD || -unitNz < OVERHANG_NORMAL_Z_THRESHOLD)
        ) {
          candidates.push({ triIndex, islandId, unitNz });
        }
      }
    }

    triIndex += 1;
  }

  let floatingIslandCount = 0;
  const islandInverted: boolean[] = [];
  for (const stats of islandStats) {
    if (Number.isFinite(stats.minZ) && stats.minZ > BUILD_PLATE_Z_EPSILON) {
      floatingIslandCount += 1;
    }
    islandInverted.push(isClosedInvertedIsland(stats));
  }

  const overhangTriangleIndices: number[] = [];
  for (const candidate of candidates) {
    const isInverted = candidate.islandId >= 0 && islandInverted[candidate.islandId];
    const effectiveUnitNz = isInverted ? -candidate.unitNz : candidate.unitNz;
    if (effectiveUnitNz < OVERHANG_NORMAL_Z_THRESHOLD) {
      overhangTriangleIndices.push(candidate.triIndex);
    }
  }

  const overhangTriangleCount = overhangTriangleIndices.length;
  const overhangPercent =
    totalTriangleCount === 0
      ? 0
      : Number(((overhangTriangleCount / totalTriangleCount) * 100).toFixed(1));
  const openEdgeCount = countOpenEdges(meshEdges);
  const isWatertight = totalTriangleCount > 0 && meshEdges.size > 0 && openEdgeCount === 0;

  return {
    overhangTriangleCount,
    totalTriangleCount,
    overhangPercent,
    floatingIslandCount,
    overhangTriangleIndices,
    openEdgeCount,
    isWatertight,
  };
}

/**
 * Builds a standalone non-indexed BufferGeometry containing only the steep
 * overhang triangles from `analysis`, with vertex normals computed for overlay
 * rendering in the 3D viewport.
 */
export function buildOverhangHighlightGeometry(
  geometry: THREE.BufferGeometry,
  analysis: PrintabilityAnalysis,
): THREE.BufferGeometry {
  const highlight = new THREE.BufferGeometry();
  const access = getTriangleAccess(geometry);
  if (access === null || analysis.overhangTriangleIndices.length === 0) {
    return highlight;
  }

  const positions = new Float32Array(analysis.overhangTriangleIndices.length * 9);
  let writeFloat = 0;

  for (const triIndex of analysis.overhangTriangleIndices) {
    if (!Number.isInteger(triIndex) || triIndex < 0 || triIndex >= access.triangleCount) {
      continue;
    }
    const tri = readFiniteTriangle(access, triIndex);
    if (tri === null) {
      continue;
    }

    const ux = tri.x1 - tri.x0;
    const uy = tri.y1 - tri.y0;
    const vx = tri.x2 - tri.x0;
    const vy = tri.y2 - tri.y0;
    const rawNz = ux * vy - uy * vx;

    positions[writeFloat] = tri.x0;
    positions[writeFloat + 1] = tri.y0;
    positions[writeFloat + 2] = tri.z0;

    if (rawNz > 0) {
      // Triangle came from an inward-wound closed island; reverse winding so
      // highlight normals point outward along the downward overhang face.
      positions[writeFloat + 3] = tri.x2;
      positions[writeFloat + 4] = tri.y2;
      positions[writeFloat + 5] = tri.z2;

      positions[writeFloat + 6] = tri.x1;
      positions[writeFloat + 7] = tri.y1;
      positions[writeFloat + 8] = tri.z1;
    } else {
      positions[writeFloat + 3] = tri.x1;
      positions[writeFloat + 4] = tri.y1;
      positions[writeFloat + 5] = tri.z1;

      positions[writeFloat + 6] = tri.x2;
      positions[writeFloat + 7] = tri.y2;
      positions[writeFloat + 8] = tri.z2;
    }
    writeFloat += 9;
  }

  if (writeFloat === 0) {
    return highlight;
  }

  const packed = writeFloat === positions.length ? positions : positions.slice(0, writeFloat);
  highlight.setAttribute('position', new THREE.BufferAttribute(packed, 3));
  highlight.computeVertexNormals();
  highlight.computeBoundingBox();
  highlight.computeBoundingSphere();
  return highlight;
}
