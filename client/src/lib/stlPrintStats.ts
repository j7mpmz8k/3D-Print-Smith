// Pure Three.js geometry analyzer for 3D-printing volume and filament weight
// estimates. Zero React imports.

import * as THREE from 'three';

const PLA_DENSITY_G_PER_CM3 = 1.24;
// Effective fill factor representing typical ~20% infill plus perimeter shells.
const EFFECTIVE_FILL_FACTOR = 0.35;

function roundValue(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}

export interface StlPrintStats {
  volumeCm3: number;
  estimatedWeightGrams: number;
  triangleCount: number;
}

/**
 * Computes triangle count, enclosed volume (cm³), and estimated PLA filament
 * weight (grams) for an indexed or non-indexed BufferGeometry via signed
 * tetrahedron volume summation.
 */
export function computeStlPrintStats(geometry: THREE.BufferGeometry): StlPrintStats {
  const positionAttr = geometry.getAttribute('position');
  if (positionAttr === undefined || positionAttr.count < 3) {
    return {
      volumeCm3: 0,
      estimatedWeightGrams: 0,
      triangleCount: 0,
    };
  }

  const indexAttr = geometry.getIndex();
  const vertexCount = positionAttr.count;
  const triangleCount =
    indexAttr !== null ? Math.floor(indexAttr.count / 3) : Math.floor(vertexCount / 3);

  if (triangleCount < 1) {
    return {
      volumeCm3: 0,
      estimatedWeightGrams: 0,
      triangleCount: 0,
    };
  }

  // Anchor coordinates to the first vertex to prevent floating-point
  // cancellation when a closed mesh is translated far from the origin.
  const firstVertexIndex = indexAttr !== null ? indexAttr.getX(0) : 0;
  const originX =
    firstVertexIndex >= 0 && firstVertexIndex < vertexCount ? positionAttr.getX(firstVertexIndex) : 0;
  const originY =
    firstVertexIndex >= 0 && firstVertexIndex < vertexCount ? positionAttr.getY(firstVertexIndex) : 0;
  const originZ =
    firstVertexIndex >= 0 && firstVertexIndex < vertexCount ? positionAttr.getZ(firstVertexIndex) : 0;

  let signedVolumeTimesSix = 0;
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
      const x0 = positionAttr.getX(i0) - originX;
      const y0 = positionAttr.getY(i0) - originY;
      const z0 = positionAttr.getZ(i0) - originZ;

      const x1 = positionAttr.getX(i1) - originX;
      const y1 = positionAttr.getY(i1) - originY;
      const z1 = positionAttr.getZ(i1) - originZ;

      const x2 = positionAttr.getX(i2) - originX;
      const y2 = positionAttr.getY(i2) - originY;
      const z2 = positionAttr.getZ(i2) - originZ;

      const crossX = y1 * z2 - z1 * y2;
      const crossY = z1 * x2 - x1 * z2;
      const crossZ = x1 * y2 - y1 * x2;
      const tetraSix = x0 * crossX + y0 * crossY + z0 * crossZ;

      if (Number.isFinite(tetraSix)) {
        signedVolumeTimesSix += tetraSix;
      }
    }

    triIndex += 1;
  }

  const volumeMm3 = Math.abs(signedVolumeTimesSix) / 6;
  if (!Number.isFinite(volumeMm3)) {
    return {
      volumeCm3: 0,
      estimatedWeightGrams: 0,
      triangleCount,
    };
  }

  const rawVolumeCm3 = volumeMm3 / 1000;
  const rawWeightGrams = rawVolumeCm3 * PLA_DENSITY_G_PER_CM3 * EFFECTIVE_FILL_FACTOR;

  return {
    volumeCm3: roundValue(rawVolumeCm3, 3),
    estimatedWeightGrams: roundValue(rawWeightGrams, 2),
    triangleCount,
  };
}
