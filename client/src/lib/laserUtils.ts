// Pure STL centering and 3D Laser Pointer helpers (color formatting,
// native-coordinate highlight aggregation, and 2D glow stroke rendering).
// Zero React imports.

import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import type { AiLaserHighlight, LaserColor } from '../api/aiApi';

const LASER_COLOR_ORDER: LaserColor[] = ['red', 'green', 'blue', 'yellow'];
const MAX_LASER_POINT_COUNT = 100000;

interface DimensionsMm {
  x: number;
  y: number;
  z: number;
}

function hasValidUnitNormals(geometry: THREE.BufferGeometry): boolean {
  const positionAttr = geometry.getAttribute('position');
  const normalAttr = geometry.getAttribute('normal');
  if (
    positionAttr === undefined
    || normalAttr === undefined
    || normalAttr.count < positionAttr.count
  ) {
    return false;
  }
  let index = 0;
  while (index < normalAttr.count) {
    const nx = normalAttr.getX(index);
    const ny = normalAttr.getY(index);
    const nz = normalAttr.getZ(index);
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
      return false;
    }
    const lenSq = nx * nx + ny * ny + nz * nz;
    if (!Number.isFinite(lenSq) || lenSq < 1e-12 || Math.abs(lenSq - 1) > 1e-2) {
      return false;
    }
    index += 1;
  }
  return true;
}

function roundCoord(value: number): number {
  const rounded = Number(value.toFixed(2));
  if (Object.is(rounded, -0)) {
    return 0;
  }
  return rounded;
}

export interface ParsedModel {
  geometry: THREE.BufferGeometry;
  dimensions: DimensionsMm;
  rawCenterX: number;
  rawCenterY: number;
  rawMinZ: number;
  rawMaxZ: number;
  maxExtent: number;
}

export interface LaserPoint2d {
  nx: number;
  ny: number;
}

export interface LaserHit3d {
  x: number;
  y: number;
  z: number;
}

export interface LaserStroke {
  color: LaserColor;
  points2d: LaserPoint2d[];
  hits3d: LaserHit3d[];
}

export function getLaserColorHex(color: LaserColor): string {
  switch (color) {
    case 'red':
      return '#ef4444';
    case 'green':
      return '#22c55e';
    case 'blue':
      return '#3b82f6';
    case 'yellow':
      return '#eab308';
  }
}

export function getLaserColorLabel(color: LaserColor): string {
  switch (color) {
    case 'red':
      return 'Red';
    case 'green':
      return 'Green';
    case 'blue':
      return 'Blue';
    case 'yellow':
      return 'Yellow';
  }
}

export function parseAndCenterStl(stl: ArrayBuffer): ParsedModel {
  const loader = new STLLoader();
  const geometry = loader.parse(stl);
  geometry.computeBoundingBox();

  const box = geometry.boundingBox;
  if (box === null || box.isEmpty()) {
    return {
      geometry,
      dimensions: { x: 0, y: 0, z: 0 },
      rawCenterX: 0,
      rawCenterY: 0,
      rawMinZ: 0,
      rawMaxZ: 0,
      maxExtent: 0,
    };
  }

  const sizeX = Math.max(0, box.max.x - box.min.x);
  const sizeY = Math.max(0, box.max.y - box.min.y);
  const sizeZ = Math.max(0, box.max.z - box.min.z);
  const rawCenterX = (box.min.x + box.max.x) / 2;
  const rawCenterY = (box.min.y + box.max.y) / 2;
  const rawMinZ = box.min.z;
  const rawMaxZ = box.max.z;
  const maxExtent = Math.max(
    Math.abs(box.min.x),
    Math.abs(box.max.x),
    Math.abs(box.min.y),
    Math.abs(box.max.y),
    Math.abs(box.min.z),
    Math.abs(box.max.z),
    sizeX,
    sizeY,
    sizeZ,
  );

  geometry.translate(-rawCenterX, -rawCenterY, -rawMinZ);
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  if (!hasValidUnitNormals(geometry)) {
    geometry.deleteAttribute('normal');
    geometry.computeVertexNormals();
  }

  return {
    geometry,
    dimensions: { x: sizeX, y: sizeY, z: sizeZ },
    rawCenterX,
    rawCenterY,
    rawMinZ,
    rawMaxZ,
    maxExtent,
  };
}

export function aggregateLaserHighlights(strokes: LaserStroke[]): AiLaserHighlight[] {
  const grouped = new Map<LaserColor, LaserHit3d[]>();
  for (const stroke of strokes) {
    if (stroke.hits3d.length === 0) {
      continue;
    }
    let bucket = grouped.get(stroke.color);
    if (bucket === undefined) {
      bucket = [];
      grouped.set(stroke.color, bucket);
    }
    for (const hit of stroke.hits3d) {
      bucket.push(hit);
    }
  }

  const highlights: AiLaserHighlight[] = [];
  for (const color of LASER_COLOR_ORDER) {
    const points = grouped.get(color);
    if (points === undefined || points.length === 0) {
      continue;
    }
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let sumX = 0;
    let sumY = 0;
    let sumZ = 0;
    let validCount = 0;

    for (const point of points) {
      if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || !Number.isFinite(point.z)) {
        continue;
      }
      if (point.x < minX) {
        minX = point.x;
      }
      if (point.y < minY) {
        minY = point.y;
      }
      if (point.z < minZ) {
        minZ = point.z;
      }
      if (point.x > maxX) {
        maxX = point.x;
      }
      if (point.y > maxY) {
        maxY = point.y;
      }
      if (point.z > maxZ) {
        maxZ = point.z;
      }
      sumX += point.x;
      sumY += point.y;
      sumZ += point.z;
      validCount += 1;
    }

    if (validCount < 1) {
      continue;
    }

    const rMinX = roundCoord(minX);
    const rMinY = roundCoord(minY);
    const rMinZ = roundCoord(minZ);
    const rMaxX = Math.max(rMinX, roundCoord(maxX));
    const rMaxY = Math.max(rMinY, roundCoord(maxY));
    const rMaxZ = Math.max(rMinZ, roundCoord(maxZ));
    const centerX = Math.min(rMaxX, Math.max(rMinX, roundCoord(sumX / validCount)));
    const centerY = Math.min(rMaxY, Math.max(rMinY, roundCoord(sumY / validCount)));
    const centerZ = Math.min(rMaxZ, Math.max(rMinZ, roundCoord(sumZ / validCount)));

    highlights.push({
      color,
      minX: rMinX,
      minY: rMinY,
      minZ: rMinZ,
      maxX: rMaxX,
      maxY: rMaxY,
      maxZ: rMaxZ,
      centerX,
      centerY,
      centerZ,
      pointCount: Math.min(validCount, MAX_LASER_POINT_COUNT),
    });
  }

  return highlights;
}

export function drawLaserCanvas(canvas: HTMLCanvasElement, strokes: LaserStroke[]): void {
  const ctx = canvas.getContext('2d');
  if (ctx === null) {
    return;
  }
  const width = canvas.width;
  const height = canvas.height;
  ctx.clearRect(0, 0, width, height);
  if (width === 0 || height === 0 || strokes.length === 0) {
    return;
  }

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (const stroke of strokes) {
    if (stroke.points2d.length === 0) {
      continue;
    }
    const hex = getLaserColorHex(stroke.color);
    const first = stroke.points2d[0];
    const startX = first.nx * width;
    const startY = first.ny * height;

    if (stroke.points2d.length === 1) {
      ctx.save();
      ctx.shadowColor = hex;
      ctx.shadowBlur = 12 * dpr;
      ctx.fillStyle = hex;
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      ctx.arc(startX, startY, 5 * dpr, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
      continue;
    }

    const tracePath = (): void => {
      ctx.beginPath();
      ctx.moveTo(startX, startY);
      for (const [index, pt] of stroke.points2d.entries()) {
        if (index === 0) {
          continue;
        }
        ctx.lineTo(pt.nx * width, pt.ny * height);
      }
    };

    ctx.save();
    ctx.strokeStyle = hex;
    ctx.shadowColor = hex;
    ctx.shadowBlur = 14 * dpr;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 10 * dpr;
    tracePath();
    ctx.stroke();

    ctx.shadowBlur = 4 * dpr;
    ctx.globalAlpha = 0.95;
    ctx.lineWidth = 4 * dpr;
    tracePath();
    ctx.stroke();
    ctx.restore();
  }
}
