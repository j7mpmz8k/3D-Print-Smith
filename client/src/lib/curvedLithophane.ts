// Pure watertight binary STL generator for curved ('arc') and 360-degree
// hollow ('cylinder') lithophanes. Emits canonical binary STL bytes
// (84 + triCount * 50) seated at Z = 0 with outward CCW normals and
// automatic downsampling below the server's 500k triangle ceiling.
// Zero React imports.

const STL_HEADER_BYTES = 84;
const STL_TRIANGLE_BYTES = 50;
const STL_HEADER_LABEL = 'PrintSmith curved lithophane binary STL';
const MAX_TRIANGLES = 450000;
const MIN_WIDTH_MM = 10;
const MAX_WIDTH_MM = 220;
const MIN_THICKNESS_MM = 0.4;
const MAX_THICKNESS_MM = 12;
const MAX_BORDER_MM = 10;
const MIN_ARC_DEGREES = 60;
const MAX_ARC_DEGREES = 240;
const BORDER_EPSILON = 1e-9;

interface GridDimensions {
  width: number;
  height: number;
}

interface VertexArrays {
  innerX: Float32Array;
  innerY: Float32Array;
  outerX: Float32Array;
  outerY: Float32Array;
  rowZ: Float32Array;
}

function assertValidInputs(
  luminanceGrid: Uint8Array,
  gridWidth: number,
  gridHeight: number,
  options: CurvedLithophaneOptions,
): void {
  if (!Number.isInteger(gridWidth) || gridWidth < 2) {
    throw new Error('gridWidth must be an integer of at least 2.');
  }
  if (!Number.isInteger(gridHeight) || gridHeight < 2) {
    throw new Error('gridHeight must be an integer of at least 2.');
  }
  if (luminanceGrid.length !== gridWidth * gridHeight) {
    throw new Error('luminanceGrid length must equal gridWidth * gridHeight.');
  }
  if (options.shape !== 'arc' && options.shape !== 'cylinder') {
    throw new Error('shape must be "arc" or "cylinder".');
  }
  if (
    !Number.isFinite(options.widthMm)
    || options.widthMm < MIN_WIDTH_MM
    || options.widthMm > MAX_WIDTH_MM
  ) {
    throw new Error(`widthMm must be between ${MIN_WIDTH_MM} and ${MAX_WIDTH_MM} millimetres.`);
  }
  if (
    !Number.isFinite(options.minThicknessMm)
    || !Number.isFinite(options.maxThicknessMm)
    || options.minThicknessMm < MIN_THICKNESS_MM
    || options.maxThicknessMm > MAX_THICKNESS_MM
    || options.minThicknessMm >= options.maxThicknessMm
  ) {
    throw new Error(
      `Thickness bounds must satisfy ${MIN_THICKNESS_MM} <= minThicknessMm < maxThicknessMm <= ${MAX_THICKNESS_MM}.`,
    );
  }
  if (
    !Number.isFinite(options.borderMm)
    || options.borderMm < 0
    || options.borderMm > MAX_BORDER_MM
  ) {
    throw new Error(`borderMm must be between 0 and ${MAX_BORDER_MM} millimetres.`);
  }
  if (options.shape === 'arc') {
    if (
      !Number.isFinite(options.arcDegrees)
      || options.arcDegrees < MIN_ARC_DEGREES
      || options.arcDegrees > MAX_ARC_DEGREES
    ) {
      throw new Error(
        `arcDegrees must be between ${MIN_ARC_DEGREES} and ${MAX_ARC_DEGREES} degrees.`,
      );
    }
  }
}

function estimateTriangleCount(
  shape: 'arc' | 'cylinder',
  width: number,
  height: number,
): number {
  if (shape === 'cylinder') {
    return 4 * width * height;
  }
  return 4 * (width * height - 1);
}

function computeResampledDimensions(
  shape: 'arc' | 'cylinder',
  gridWidth: number,
  gridHeight: number,
): GridDimensions {
  const minWidth = shape === 'cylinder' ? 3 : 2;
  const minHeight = 2;
  let width = gridWidth < minWidth ? minWidth : gridWidth;
  let height = gridHeight;

  while (estimateTriangleCount(shape, width, height) > MAX_TRIANGLES) {
    const currentTriangles = estimateTriangleCount(shape, width, height);
    const scale = Math.sqrt(MAX_TRIANGLES / currentTriangles);
    let nextWidth = Math.max(minWidth, Math.floor(width * scale));
    let nextHeight = Math.max(minHeight, Math.floor(height * scale));

    if (nextWidth === width && nextHeight === height) {
      if (width > minWidth && width >= height) {
        nextWidth = Math.max(minWidth, Math.floor(MAX_TRIANGLES / (4 * height)));
        if (nextWidth >= width) {
          nextWidth = width - 1;
        }
      } else {
        nextHeight = Math.max(minHeight, Math.floor(MAX_TRIANGLES / (4 * width)));
        if (nextHeight >= height) {
          nextHeight = height - 1;
        }
      }
    }

    width = nextWidth;
    height = nextHeight;
  }

  return { width, height };
}

function resampleLuminanceGrid(
  source: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number,
): Uint8Array {
  if (srcWidth === dstWidth && srcHeight === dstHeight) {
    return source;
  }

  const resampled = new Uint8Array(dstWidth * dstHeight);
  let dstRow = 0;
  while (dstRow < dstHeight) {
    const v = (dstRow * (srcHeight - 1)) / (dstHeight - 1);
    const y0 = Math.floor(v);
    const y1 = Math.min(srcHeight - 1, y0 + 1);
    const fy = v - y0;

    let dstCol = 0;
    while (dstCol < dstWidth) {
      const u = (dstCol * (srcWidth - 1)) / (dstWidth - 1);
      const x0 = Math.floor(u);
      const x1 = Math.min(srcWidth - 1, x0 + 1);
      const fx = u - x0;

      const v00 = source[y0 * srcWidth + x0];
      const v10 = source[y0 * srcWidth + x1];
      const v01 = source[y1 * srcWidth + x0];
      const v11 = source[y1 * srcWidth + x1];

      const top = v00 + (v10 - v00) * fx;
      const bottom = v01 + (v11 - v01) * fx;
      const value = Math.round(top + (bottom - top) * fy);
      resampled[dstRow * dstWidth + dstCol] = Math.max(0, Math.min(255, value));
      dstCol += 1;
    }

    dstRow += 1;
  }

  return resampled;
}

function computeCellThickness(
  luminance: number,
  col: number,
  row: number,
  width: number,
  height: number,
  heightMm: number,
  options: CurvedLithophaneOptions,
): number {
  if (options.borderMm > 0) {
    const distTop = (row / (height - 1)) * heightMm;
    const distBottom = ((height - 1 - row) / (height - 1)) * heightMm;
    if (distTop <= options.borderMm + BORDER_EPSILON || distBottom <= options.borderMm + BORDER_EPSILON) {
      return options.maxThicknessMm;
    }
    if (options.shape === 'arc') {
      const distLeft = (col / (width - 1)) * options.widthMm;
      const distRight = ((width - 1 - col) / (width - 1)) * options.widthMm;
      if (
        distLeft <= options.borderMm + BORDER_EPSILON
        || distRight <= options.borderMm + BORDER_EPSILON
      ) {
        return options.maxThicknessMm;
      }
    }
  }

  const normalized = luminance / 255;
  const weight = options.invert ? 1 - normalized : normalized;
  return options.minThicknessMm + weight * (options.maxThicknessMm - options.minThicknessMm);
}

function buildVertexArrays(
  grid: Uint8Array,
  width: number,
  height: number,
  heightMm: number,
  options: CurvedLithophaneOptions,
): VertexArrays {
  const innerX = new Float32Array(width);
  const innerY = new Float32Array(width);
  const sinTheta = new Float64Array(width);
  const negCosTheta = new Float64Array(width);

  let rInner: number;
  let yOffset: number;
  if (options.shape === 'cylinder') {
    rInner = options.widthMm / (2 * Math.PI);
    yOffset = 0;
  } else {
    const arcRad = (options.arcDegrees * Math.PI) / 180;
    rInner = options.widthMm / arcRad;
    yOffset = (rInner * (1 + Math.cos(arcRad / 2))) / 2;
  }

  let col = 0;
  while (col < width) {
    let theta: number;
    if (options.shape === 'cylinder') {
      theta = (col / width) * 2 * Math.PI;
    } else {
      const arcRad = (options.arcDegrees * Math.PI) / 180;
      theta = -arcRad / 2 + (col / (width - 1)) * arcRad;
    }
    const sinVal = Math.sin(theta);
    const negCosVal = -Math.cos(theta);
    sinTheta[col] = sinVal;
    negCosTheta[col] = negCosVal;
    innerX[col] = rInner * sinVal;
    innerY[col] = rInner * negCosVal + yOffset;
    col += 1;
  }

  const rowZ = new Float32Array(height);
  let row = 0;
  while (row < height) {
    rowZ[row] = row === height - 1 ? 0 : ((height - 1 - row) / (height - 1)) * heightMm;
    row += 1;
  }

  const outerX = new Float32Array(width * height);
  const outerY = new Float32Array(width * height);
  row = 0;
  while (row < height) {
    col = 0;
    while (col < width) {
      const idx = row * width + col;
      const thickness = computeCellThickness(
        grid[idx],
        col,
        row,
        width,
        height,
        heightMm,
        options,
      );
      const radius = rInner + thickness;
      outerX[idx] = radius * sinTheta[col];
      outerY[idx] = radius * negCosTheta[col] + yOffset;
      col += 1;
    }
    row += 1;
  }

  return { innerX, innerY, outerX, outerY, rowZ };
}

function writeTriangle(
  view: DataView,
  offset: number,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
): number {
  const ux = x1 - x0;
  const uy = y1 - y0;
  const uz = z1 - z0;
  const vx = x2 - x0;
  const vy = y2 - y0;
  const vz = z2 - z0;

  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
  if (length > 0 && Number.isFinite(length)) {
    nx /= length;
    ny /= length;
    nz /= length;
  } else {
    nx = 0;
    ny = 0;
    nz = 0;
  }

  view.setFloat32(offset, nx, true);
  view.setFloat32(offset + 4, ny, true);
  view.setFloat32(offset + 8, nz, true);

  view.setFloat32(offset + 12, x0, true);
  view.setFloat32(offset + 16, y0, true);
  view.setFloat32(offset + 20, z0, true);

  view.setFloat32(offset + 24, x1, true);
  view.setFloat32(offset + 28, y1, true);
  view.setFloat32(offset + 32, z1, true);

  view.setFloat32(offset + 36, x2, true);
  view.setFloat32(offset + 40, y2, true);
  view.setFloat32(offset + 44, z2, true);

  view.setUint16(offset + 48, 0, true);
  return offset + STL_TRIANGLE_BYTES;
}

function writeQuad(
  view: DataView,
  offset: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  dx: number,
  dy: number,
  dz: number,
): number {
  const nextOffset = writeTriangle(view, offset, ax, ay, az, bx, by, bz, cx, cy, cz);
  return writeTriangle(view, nextOffset, ax, ay, az, cx, cy, cz, dx, dy, dz);
}

export type LithophaneShape = 'flat' | 'arc' | 'cylinder';

export interface CurvedLithophaneOptions {
  shape: 'arc' | 'cylinder';
  widthMm: number;
  minThicknessMm: number;
  maxThicknessMm: number;
  invert: boolean;
  borderMm: number;
  arcDegrees: number;
}

export function writeStlHeaderLabel(bytes: Uint8Array, label: string): void {
  let index = 0;
  while (index < label.length && index < 80) {
    bytes[index] = label.charCodeAt(index);
    index += 1;
  }
}

/**
 * Generates a closed, watertight canonical binary STL for either a freestanding
 * curved arc ('arc') or 360-degree hollow lamp ('cylinder') lithophane seated
 * at Z = 0 with outward counter-clockwise triangle winding.
 */
export function generateCurvedLithophaneStl(
  luminanceGrid: Uint8Array,
  gridWidth: number,
  gridHeight: number,
  options: CurvedLithophaneOptions,
): ArrayBuffer {
  assertValidInputs(luminanceGrid, gridWidth, gridHeight, options);

  const heightMm = options.widthMm * (gridHeight / gridWidth);
  const dims = computeResampledDimensions(options.shape, gridWidth, gridHeight);
  const width = dims.width;
  const height = dims.height;
  const grid = resampleLuminanceGrid(luminanceGrid, gridWidth, gridHeight, width, height);
  const vertices = buildVertexArrays(grid, width, height, heightMm, options);

  const triangleCount = estimateTriangleCount(options.shape, width, height);
  const buffer = new ArrayBuffer(STL_HEADER_BYTES + triangleCount * STL_TRIANGLE_BYTES);
  writeStlHeaderLabel(new Uint8Array(buffer), STL_HEADER_LABEL);
  const view = new DataView(buffer);
  view.setUint32(80, triangleCount, true);

  const colSegments = options.shape === 'cylinder' ? width : width - 1;
  const { innerX, innerY, outerX, outerY, rowZ } = vertices;
  let offset = STL_HEADER_BYTES;

  // Outer relief wall (+e_r) and inner smooth wall (-e_r)
  let row = 0;
  while (row < height - 1) {
    const r0 = row;
    const r1 = row + 1;
    const zTop = rowZ[r0];
    const zBot = rowZ[r1];
    const row0Base = r0 * width;
    const row1Base = r1 * width;

    let col = 0;
    while (col < colSegments) {
      const c0 = col;
      const c1 = options.shape === 'cylinder' ? (col + 1) % width : col + 1;

      const oBL = row1Base + c0;
      const oBR = row1Base + c1;
      const oTR = row0Base + c1;
      const oTL = row0Base + c0;

      offset = writeQuad(
        view,
        offset,
        outerX[oBL],
        outerY[oBL],
        zBot,
        outerX[oBR],
        outerY[oBR],
        zBot,
        outerX[oTR],
        outerY[oTR],
        zTop,
        outerX[oTL],
        outerY[oTL],
        zTop,
      );

      offset = writeQuad(
        view,
        offset,
        innerX[c0],
        innerY[c0],
        zBot,
        innerX[c0],
        innerY[c0],
        zTop,
        innerX[c1],
        innerY[c1],
        zTop,
        innerX[c1],
        innerY[c1],
        zBot,
      );

      col += 1;
    }

    row += 1;
  }

  // Top cap (+Z, row = 0) and bottom cap (-Z, row = height - 1)
  const topZ = rowZ[0];
  const bottomZ = rowZ[height - 1];
  const bottomRowBase = (height - 1) * width;
  let capCol = 0;
  while (capCol < colSegments) {
    const c0 = capCol;
    const c1 = options.shape === 'cylinder' ? (capCol + 1) % width : capCol + 1;

    offset = writeQuad(
      view,
      offset,
      outerX[c0],
      outerY[c0],
      topZ,
      outerX[c1],
      outerY[c1],
      topZ,
      innerX[c1],
      innerY[c1],
      topZ,
      innerX[c0],
      innerY[c0],
      topZ,
    );

    const ob0 = bottomRowBase + c0;
    const ob1 = bottomRowBase + c1;
    offset = writeQuad(
      view,
      offset,
      innerX[c0],
      innerY[c0],
      bottomZ,
      innerX[c1],
      innerY[c1],
      bottomZ,
      outerX[ob1],
      outerY[ob1],
      bottomZ,
      outerX[ob0],
      outerY[ob0],
      bottomZ,
    );

    capCol += 1;
  }

  // Left (-e_theta, col = 0) and right (+e_theta, col = width - 1) end caps for open arcs
  if (options.shape === 'arc') {
    const rightCol = width - 1;
    let sideRow = 0;
    while (sideRow < height - 1) {
      const r0 = sideRow;
      const r1 = sideRow + 1;
      const zTop = rowZ[r0];
      const zBot = rowZ[r1];

      const leftBot = r1 * width;
      const leftTop = r0 * width;
      offset = writeQuad(
        view,
        offset,
        innerX[0],
        innerY[0],
        zBot,
        outerX[leftBot],
        outerY[leftBot],
        zBot,
        outerX[leftTop],
        outerY[leftTop],
        zTop,
        innerX[0],
        innerY[0],
        zTop,
      );

      const rightBot = r1 * width + rightCol;
      const rightTop = r0 * width + rightCol;
      offset = writeQuad(
        view,
        offset,
        outerX[rightBot],
        outerY[rightBot],
        zBot,
        innerX[rightCol],
        innerY[rightCol],
        zBot,
        innerX[rightCol],
        innerY[rightCol],
        zTop,
        outerX[rightTop],
        outerY[rightTop],
        zTop,
      );

      sideRow += 1;
    }
  }

  return buffer;
}
