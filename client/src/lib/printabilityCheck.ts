// Pure printability analyzer for centered OpenSCAD Z-up BufferGeometries
// (minZ === 0 on the build plate). Detects steep overhangs (> 45 degrees from
// vertical above the build plate), disconnected floating islands, and
// open/non-manifold edges, and builds a non-indexed highlight BufferGeometry
// for 3D overlay rendering. Zero React imports.

import * as THREE from 'three';
import {
  analyzeMeshIslands,
  getTriangleAccess,
  makeVertexKey,
  readFiniteTriangle,
  type MeshIslandAnalysis,
} from './meshIslands';

// Small float32 tolerance (~0.008 deg) prevents exact 45-degree OpenSCAD
// chamfers quantized in binary STL Float32Array from false-positiving while
// preserving detection of steeper (> 45 deg) overhangs.
const OVERHANG_NORMAL_Z_THRESHOLD = -Math.SQRT1_2 - 1e-4;
const BUILD_PLATE_Z_EPSILON = 0.2;
const MIN_NORMAL_LENGTH = 1e-12;
const WATERTIGHT_VOLUME_EPSILON = 1e-9;

interface IslandVolumeStats {
  minZ: number;
  validTriCount: number;
  hasRef: boolean;
  refX: number;
  refY: number;
  refZ: number;
  signedVol6: number;
  hasEdges: boolean;
  hasUnbalancedEdge: boolean;
}

interface OverhangCandidate {
  triIndex: number;
  islandId: number;
  unitNz: number;
}

interface EdgeHalfCounts {
  forward: number;
  reverse: number;
  islandId: number;
}

function recordHalfEdgeCounts(
  edgeCounts: Map<string, EdgeHalfCounts>,
  islandStats: IslandVolumeStats[],
  fromKey: string,
  toKey: string,
  islandId: number,
): void {
  const isForward = fromKey < toKey;
  const edgeKey = isForward ? `${fromKey}|${toKey}` : `${toKey}|${fromKey}`;
  const existing = edgeCounts.get(edgeKey);
  if (existing === undefined) {
    edgeCounts.set(edgeKey, {
      forward: isForward ? 1 : 0,
      reverse: isForward ? 0 : 1,
      islandId,
    });
  } else {
    if (isForward) {
      existing.forward += 1;
    } else {
      existing.reverse += 1;
    }
    if (existing.islandId !== islandId) {
      if (existing.islandId >= 0) {
        islandStats[existing.islandId].hasUnbalancedEdge = true;
      }
      if (islandId >= 0) {
        islandStats[islandId].hasUnbalancedEdge = true;
      }
      existing.islandId = -1;
    }
  }
}

function evaluateEdgeTopology(
  edgeCounts: Map<string, EdgeHalfCounts>,
  islandStats: IslandVolumeStats[],
): number {
  let openEdgeCount = 0;
  for (const counts of edgeCounts.values()) {
    const isBalanced = counts.forward === counts.reverse;
    if (!isBalanced || counts.forward + counts.reverse !== 2) {
      openEdgeCount += 1;
    }
    if (counts.islandId >= 0) {
      const stats = islandStats[counts.islandId];
      stats.hasEdges = true;
      if (!isBalanced) {
        stats.hasUnbalancedEdge = true;
      }
    }
  }
  return openEdgeCount;
}

function isClosedInvertedIsland(stats: IslandVolumeStats): boolean {
  if (
    stats.validTriCount < 4
    || stats.signedVol6 >= -WATERTIGHT_VOLUME_EPSILON
    || !stats.hasEdges
    || stats.hasUnbalancedEdge
  ) {
    return false;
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
export function analyzePrintability(
  geometry: THREE.BufferGeometry,
  precomputedIslands?: MeshIslandAnalysis,
): PrintabilityAnalysis {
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

  const islandAnalysis =
    precomputedIslands !== undefined ? precomputedIslands : analyzeMeshIslands(geometry);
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
      hasEdges: false,
      hasUnbalancedEdge: false,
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
          }
        }

        if (k0 !== k1 && k1 !== k2 && k2 !== k0) {
          recordHalfEdgeCounts(meshEdges, islandStats, k0, k1, islandId);
          recordHalfEdgeCounts(meshEdges, islandStats, k1, k2, islandId);
          recordHalfEdgeCounts(meshEdges, islandStats, k2, k0, islandId);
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

  const openEdgeCount = evaluateEdgeTopology(meshEdges, islandStats);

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
