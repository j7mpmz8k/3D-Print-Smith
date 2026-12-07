// Non-destructive OpenSCAD geometric transform wrappers (rotate, scale,
// mirror, Z-plane cut, lay flat, drop to bed, resize mm, drill hole, and text
// stamp). Each transform wraps the existing source inside a unique
// `__ps_edit_<N>()` module while hoisting top-level `use`/`include` directives
// and Customizer parameters so repeated edits nest safely without variable or
// module name collisions. Zero React imports.

import {
  advanceScadScannerLine,
  createScadScanner,
  escapeScadString,
  isScadParamLine,
  stripControlChars,
} from './scadParams';

const EDIT_MODULE_PATTERN = /\b__ps_edit_(\d+)\b/g;
const IDENTIFIER_CHAR_PATTERN = /[a-zA-Z0-9_$]/;
const MIN_SCALE_FACTOR = 0.0001;
const MIN_PLANE_CUT_MARGIN_MM = 0.001;
const MIN_VECTOR_LENGTH = 1e-8;
const PARALLEL_DOT_EPSILON = 1e-6;
const MIN_RESIZE_MM = 0.1;
const MAX_RESIZE_MM = 5000;
const MIN_HOLE_DIAMETER_MM = 0.5;
const MAX_HOLE_DIAMETER_MM = 200;
const MAX_STAMP_LABEL_LENGTH = 40;
const MIN_STAMP_FONT_SIZE_MM = 2;
const MAX_STAMP_FONT_SIZE_MM = 100;
const MIN_STAMP_DEPTH_MM = 0.2;
const MAX_STAMP_DEPTH_MM = 20;

interface PlaneCutBounds {
  minZ: number;
  maxZ: number;
  maxExtent: number;
}

interface ScadVec3 {
  x: number;
  y: number;
  z: number;
}

interface ScadPoint2 {
  x: number;
  y: number;
}

interface ScadTargetMm {
  x: number | null;
  y: number | null;
  z: number | null;
}

interface ScadZBounds {
  minZ: number;
  maxZ: number;
}

interface RootDirectiveSpan {
  start: number;
  end: number;
  text: string;
}

function formatScadNumber(value: number): string {
  const rounded = Number(value.toFixed(4));
  if (Object.is(rounded, -0)) {
    return '0';
  }
  return rounded.toString();
}

function formatPreciseScadNumber(value: number): string {
  const rounded = Number(value.toFixed(6));
  if (Object.is(rounded, -0)) {
    return '0';
  }
  return rounded.toString();
}

function stripNonBmpForTextStamp(input: string): string {
  const cleaned = stripControlChars(input);
  let result = '';
  for (const ch of cleaned) {
    const code = ch.codePointAt(0);
    if (code === undefined || code > 0xffff) {
      continue;
    }
    result += ch;
  }
  return result;
}

function assertNonEmptyScad(scadCode: string): string {
  const trimmed = scadCode.trim();
  if (trimmed.length === 0) {
    throw new Error('Cannot apply a 3D transform to empty OpenSCAD code.');
  }
  return trimmed;
}

function assertFinite(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number.`);
  }
}

function assertPositiveDimension(value: number, label: string): void {
  assertFinite(value, label);
  if (value <= 0) {
    throw new Error(`${label} must be greater than 0.`);
  }
}

function assertTargetMm(value: number, label: string): void {
  assertFinite(value, label);
  if (value < MIN_RESIZE_MM || value > MAX_RESIZE_MM) {
    throw new Error(`${label} must be between ${MIN_RESIZE_MM} mm and ${MAX_RESIZE_MM} mm.`);
  }
}

function nextEditModuleName(scadCode: string): string {
  let highestIndex = 0;
  for (const match of scadCode.matchAll(EDIT_MODULE_PATTERN)) {
    const parsed = Number(match[1]);
    if (Number.isSafeInteger(parsed) && parsed > highestIndex) {
      highestIndex = parsed;
    }
  }
  return `__ps_edit_${highestIndex + 1}`;
}

function indentScadBody(scadBody: string): string {
  const lines = scadBody.split(/\r?\n/);
  const indented: string[] = [];
  for (const line of lines) {
    if (line.trim().length === 0) {
      indented.push('');
    } else {
      indented.push(`  ${line}`);
    }
  }
  return indented.join('\n');
}

function isWordChar(ch: string): boolean {
  return ch.length > 0 && IDENTIFIER_CHAR_PATTERN.test(ch);
}

function isWhitespaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

function skipWhitespaceAndComments(scadCode: string, startIndex: number): number {
  let index = startIndex;
  while (index < scadCode.length) {
    const ch = scadCode[index];
    const next = index + 1 < scadCode.length ? scadCode[index + 1] : '';
    if (isWhitespaceChar(ch)) {
      index += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      index += 2;
      while (index < scadCode.length && scadCode[index] !== '\n') {
        index += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      const closeIndex = scadCode.indexOf('*/', index + 2);
      if (closeIndex === -1) {
        return scadCode.length;
      }
      index = closeIndex + 2;
      continue;
    }
    break;
  }
  return index;
}

function matchRootDirectiveAt(scadCode: string, startIndex: number): RootDirectiveSpan | null {
  const prevChar = startIndex > 0 ? scadCode[startIndex - 1] : '';
  if (isWordChar(prevChar)) {
    return null;
  }

  let keyword: string;
  if (scadCode.startsWith('include', startIndex)) {
    keyword = 'include';
  } else if (scadCode.startsWith('use', startIndex)) {
    keyword = 'use';
  } else {
    return null;
  }

  const afterKeyword = startIndex + keyword.length;
  const nextAfterKeyword = afterKeyword < scadCode.length ? scadCode[afterKeyword] : '';
  if (isWordChar(nextAfterKeyword)) {
    return null;
  }

  const openAngle = skipWhitespaceAndComments(scadCode, afterKeyword);
  if (openAngle >= scadCode.length || scadCode[openAngle] !== '<') {
    return null;
  }

  const closeAngle = scadCode.indexOf('>', openAngle + 1);
  if (closeAngle === -1) {
    return null;
  }

  const normalizedPath = scadCode
    .slice(openAngle + 1, closeAngle)
    .replace(/[\t\r\n]+/g, '')
    .trim();
  if (normalizedPath.length === 0) {
    return null;
  }

  let endIndex = closeAngle + 1;
  let hasSemicolon = false;
  let scanSemi = endIndex;
  while (
    scanSemi < scadCode.length
    && (scadCode[scanSemi] === ' ' || scadCode[scanSemi] === '\t')
  ) {
    scanSemi += 1;
  }
  if (scanSemi < scadCode.length && scadCode[scanSemi] === ';') {
    hasSemicolon = true;
    endIndex = scanSemi + 1;
  }

  let directiveText = `${keyword} <${normalizedPath}>${hasSemicolon ? ';' : ''}`;

  // When a single-line directive is the only code on its line and has a trailing
  // `//` comment, keep that comment attached to the hoisted directive.
  const lineStart = startIndex === 0 ? 0 : scadCode.lastIndexOf('\n', startIndex - 1) + 1;
  const prefixOnLine = scadCode.slice(lineStart, startIndex);
  if (prefixOnLine.trim().length === 0 && !scadCode.slice(startIndex, endIndex).includes('\n')) {
    const nextNewline = scadCode.indexOf('\n', endIndex);
    const lineEnd = nextNewline === -1 ? scadCode.length : nextNewline;
    const rawTrailing = scadCode.slice(endIndex, lineEnd).replace(/\r$/, '');
    const trimmedTrailing = rawTrailing.trim();
    if (trimmedTrailing.startsWith('//')) {
      directiveText = `${directiveText} ${trimmedTrailing}`;
      endIndex = lineEnd;
    }
  }

  return {
    start: startIndex,
    end: endIndex,
    text: directiveText,
  };
}

function extractRootDirectives(scadCode: string): { directives: string[]; remainingCode: string } {
  const spans: RootDirectiveSpan[] = [];
  let braceDepth = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let inString = false;
  let escaped = false;
  let index = 0;

  while (index < scadCode.length) {
    const ch = scadCode[index];
    const next = index + 1 < scadCode.length ? scadCode[index + 1] : '';

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
      }
      index += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        index += 2;
        continue;
      }
      index += 1;
      continue;
    }

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      index += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      index += 2;
      continue;
    }
    if (ch === '"') {
      inString = true;
      escaped = false;
      index += 1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      index += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) {
        braceDepth -= 1;
      }
      index += 1;
      continue;
    }

    if (braceDepth === 0 && (ch === 'i' || ch === 'u')) {
      const matched = matchRootDirectiveAt(scadCode, index);
      if (matched !== null) {
        spans.push(matched);
        index = matched.end;
        continue;
      }
    }

    index += 1;
  }

  if (spans.length === 0) {
    return { directives: [], remainingCode: scadCode };
  }

  const directives: string[] = [];
  let remainingCode = '';
  let cursor = 0;

  for (const span of spans) {
    directives.push(span.text);
    remainingCode += scadCode.slice(cursor, span.start);

    let nextCursor = span.end;
    const prevChar = span.start > 0 ? scadCode[span.start - 1] : '';
    const nextChar = nextCursor < scadCode.length ? scadCode[nextCursor] : '';
    if (
      prevChar.length > 0
      && !isWhitespaceChar(prevChar)
      && nextChar.length > 0
      && !isWhitespaceChar(nextChar)
    ) {
      remainingCode += ' ';
    } else if (prevChar === '' || prevChar === '\n' || prevChar === '\r') {
      while (
        nextCursor < scadCode.length
        && (scadCode[nextCursor] === ' ' || scadCode[nextCursor] === '\t')
      ) {
        nextCursor += 1;
      }
    }
    cursor = nextCursor;
  }

  remainingCode += scadCode.slice(cursor);
  return { directives, remainingCode };
}

function splitHoistedHeader(scadCode: string): { headerLines: string[]; bodyCode: string } {
  const { directives, remainingCode } = extractRootDirectives(scadCode);
  const lines = remainingCode.split(/\r?\n/);
  const scanner = createScadScanner();
  const params: string[] = [];
  const bodyLines: string[] = [];

  for (const line of lines) {
    const atRootScope =
      scanner.braceDepth === 0 && !scanner.inBlockComment && !scanner.inString;
    if (atRootScope && isScadParamLine(line)) {
      params.push(line.trim());
    } else {
      bodyLines.push(line);
    }
    advanceScadScannerLine(line, scanner);
  }

  let start = 0;
  while (start < bodyLines.length && bodyLines[start].trim().length === 0) {
    start += 1;
  }
  let end = bodyLines.length;
  while (end > start && bodyLines[end - 1].trim().length === 0) {
    end -= 1;
  }

  return {
    headerLines: [...directives, ...params],
    bodyCode: bodyLines.slice(start, end).join('\n'),
  };
}

function wrapWithTransform(scadCode: string, transformLines: string[], moduleName: string): string {
  const { headerLines, bodyCode } = splitHoistedHeader(scadCode);
  const body = indentScadBody(bodyCode);
  const prefix = headerLines.length > 0 ? `${headerLines.join('\n')}\n\n` : '';
  return `${prefix}${transformLines.join('\n')}\n\nmodule ${moduleName}() {\n${body}\n}\n`;
}

export type ScadAxis = 'x' | 'y' | 'z';
export type PlaneCutKeep = 'above' | 'below';
export type TextStampMode = 'emboss' | 'deboss';

/**
 * Wraps `scadCode` in a rotation around the chosen axis (`degrees`).
 */
export function applyScadRotate(scadCode: string, axis: ScadAxis, degrees: number): string {
  const cleanCode = assertNonEmptyScad(scadCode);
  assertFinite(degrees, 'Rotation angle');

  const deg = formatScadNumber(degrees);
  let vector: string;
  switch (axis) {
    case 'x':
      vector = `[${deg}, 0, 0]`;
      break;
    case 'y':
      vector = `[0, ${deg}, 0]`;
      break;
    case 'z':
      vector = `[0, 0, ${deg}]`;
      break;
  }

  const moduleName = nextEditModuleName(cleanCode);
  return wrapWithTransform(cleanCode, [`rotate(${vector})`, `  ${moduleName}();`], moduleName);
}

/**
 * Wraps `scadCode` in a non-uniform or uniform `scale([factorX, factorY, factorZ])`.
 */
export function applyScadScale(
  scadCode: string,
  factorX: number,
  factorY: number,
  factorZ: number,
): string {
  const cleanCode = assertNonEmptyScad(scadCode);
  assertFinite(factorX, 'X scale factor');
  assertFinite(factorY, 'Y scale factor');
  assertFinite(factorZ, 'Z scale factor');
  if (
    factorX < MIN_SCALE_FACTOR
    || factorY < MIN_SCALE_FACTOR
    || factorZ < MIN_SCALE_FACTOR
  ) {
    throw new Error(`Scale factors must be at least ${MIN_SCALE_FACTOR}.`);
  }

  const fx = formatPreciseScadNumber(factorX);
  const fy = formatPreciseScadNumber(factorY);
  const fz = formatPreciseScadNumber(factorZ);
  if (Number(fx) <= 0 || Number(fy) <= 0 || Number(fz) <= 0) {
    throw new Error(`Scale factors must be at least ${MIN_SCALE_FACTOR}.`);
  }
  const moduleName = nextEditModuleName(cleanCode);
  return wrapWithTransform(
    cleanCode,
    [`scale([${fx}, ${fy}, ${fz}])`, `  ${moduleName}();`],
    moduleName,
  );
}

/**
 * Wraps `scadCode` in a `mirror(...)` across the plane perpendicular to `axis`.
 */
export function applyScadMirror(scadCode: string, axis: ScadAxis): string {
  const cleanCode = assertNonEmptyScad(scadCode);

  let vector: string;
  switch (axis) {
    case 'x':
      vector = '[1, 0, 0]';
      break;
    case 'y':
      vector = '[0, 1, 0]';
      break;
    case 'z':
      vector = '[0, 0, 1]';
      break;
  }

  const moduleName = nextEditModuleName(cleanCode);
  return wrapWithTransform(cleanCode, [`mirror(${vector})`, `  ${moduleName}();`], moduleName);
}

/**
 * Slices `scadCode` horizontally with a Z-plane cut, keeping either the region
 * `'above'` or `'below'` `cutZMm`.
 *
 * Coordinate convention:
 * - `cutZMm` is measured upward from the bottom of the model as displayed in
 *   the centered 3D preview (`0 < cutZMm < modelBounds.maxZ - modelBounds.minZ`).
 * - `modelBounds.minZ` and `modelBounds.maxZ` MUST be the **raw, uncentered
 *   STL Z bounds** from OpenSCAD so `cutWorldZ = modelBounds.minZ + cutZMm`
 *   slices at the exact visual height the user selected even when the OpenSCAD
 *   geometry does not start at `z = 0`.
 * - When `keep === 'above'`, the sliced result is translated by `-cutWorldZ`
 *   on Z so the newly cut flat bottom sits cleanly at `z = 0`.
 */
export function applyScadPlaneCut(
  scadCode: string,
  keep: PlaneCutKeep,
  cutZMm: number,
  modelBounds: PlaneCutBounds,
): string {
  const cleanCode = assertNonEmptyScad(scadCode);
  assertFinite(cutZMm, 'Cut height');
  assertFinite(modelBounds.minZ, 'Model minZ');
  assertFinite(modelBounds.maxZ, 'Model maxZ');
  assertFinite(modelBounds.maxExtent, 'Model maxExtent');

  const heightZ = modelBounds.maxZ - modelBounds.minZ;
  if (heightZ < MIN_PLANE_CUT_MARGIN_MM * 2) {
    throw new Error('Model has insufficient height and cannot be plane-cut.');
  }
  if (cutZMm < MIN_PLANE_CUT_MARGIN_MM || heightZ - cutZMm < MIN_PLANE_CUT_MARGIN_MM) {
    throw new Error(
      `Cut height must lie at least ${MIN_PLANE_CUT_MARGIN_MM} mm inside the bottom and top of the model.`,
    );
  }

  const cutWorldZ = modelBounds.minZ + cutZMm;
  const safeExtent = Math.max(Math.abs(modelBounds.maxExtent), heightZ, 100);
  const halfXY = safeExtent * 4 + 1000;
  const boxSize = halfXY * 2;
  const zPad = Math.max(heightZ, 10) + 10;

  let zStart: number;
  let zHeight: number;
  if (keep === 'below') {
    zStart = modelBounds.minZ - zPad;
    zHeight = cutZMm + zPad;
  } else {
    zStart = cutWorldZ;
    zHeight = heightZ - cutZMm + zPad;
  }

  const moduleName = nextEditModuleName(cleanCode);
  const halfStr = formatScadNumber(halfXY);
  const sizeStr = formatScadNumber(boxSize);
  const zStartStr = formatScadNumber(zStart);
  const zHeightStr = formatScadNumber(zHeight);

  if (keep === 'above' && Number(cutWorldZ.toFixed(4)) !== 0) {
    const dropZ = formatScadNumber(-cutWorldZ);
    return wrapWithTransform(
      cleanCode,
      [
        `translate([0, 0, ${dropZ}])`,
        '  intersection() {',
        `    ${moduleName}();`,
        `    translate([-${halfStr}, -${halfStr}, ${zStartStr}])`,
        `      cube([${sizeStr}, ${sizeStr}, ${zHeightStr}]);`,
        '  }',
      ],
      moduleName,
    );
  }

  return wrapWithTransform(
    cleanCode,
    [
      'intersection() {',
      `  ${moduleName}();`,
      `  translate([-${halfStr}, -${halfStr}, ${zStartStr}])`,
      `    cube([${sizeStr}, ${sizeStr}, ${zHeightStr}]);`,
      '}',
    ],
    moduleName,
  );
}

/**
 * Rotates `scadCode` so the picked `faceNormal` aligns directly downward with
 * the build plate normal `(0, 0, -1)` using exact Rodrigues axis-angle rotation.
 */
export function applyScadLayFlat(scadCode: string, faceNormal: ScadVec3): string {
  const cleanCode = assertNonEmptyScad(scadCode);
  assertFinite(faceNormal.x, 'Face normal X');
  assertFinite(faceNormal.y, 'Face normal Y');
  assertFinite(faceNormal.z, 'Face normal Z');

  const length = Math.hypot(faceNormal.x, faceNormal.y, faceNormal.z);
  if (!Number.isFinite(length) || length < MIN_VECTOR_LENGTH) {
    throw new Error('Face normal must be a non-zero finite vector.');
  }

  const nx = faceNormal.x / length;
  const ny = faceNormal.y / length;
  const nz = faceNormal.z / length;

  // Dot product of normalized faceNormal with target (0, 0, -1) is -nz.
  const dot = Math.max(-1, Math.min(1, -nz));
  if (dot >= 1 - PARALLEL_DOT_EPSILON) {
    return scadCode;
  }

  const moduleName = nextEditModuleName(cleanCode);
  if (dot <= -1 + PARALLEL_DOT_EPSILON) {
    return wrapWithTransform(
      cleanCode,
      ['rotate([180, 0, 0])', `  ${moduleName}();`],
      moduleName,
    );
  }

  // Cross product faceNormal x (0, 0, -1) = (-ny, nx, 0).
  const vx = -ny;
  const vy = nx;
  const vLen = Math.hypot(vx, vy);
  const ax = formatPreciseScadNumber(vx / vLen);
  const ay = formatPreciseScadNumber(vy / vLen);
  const degrees = formatPreciseScadNumber((Math.acos(dot) * 180) / Math.PI);

  return wrapWithTransform(
    cleanCode,
    [`rotate(a = ${degrees}, v = [${ax}, ${ay}, 0])`, `  ${moduleName}();`],
    moduleName,
  );
}

/**
 * Translates `scadCode` vertically by `-rawMinZ` so the bottom of the compiled
 * model rests flush on the `Z = 0` build plate.
 */
export function applyScadDropToBed(scadCode: string, rawMinZ: number): string {
  const cleanCode = assertNonEmptyScad(scadCode);
  assertFinite(rawMinZ, 'Model minZ');

  if (Number(rawMinZ.toFixed(4)) === 0) {
    return scadCode;
  }

  const offsetZ = formatScadNumber(-rawMinZ);
  const moduleName = nextEditModuleName(cleanCode);
  return wrapWithTransform(
    cleanCode,
    [`translate([0, 0, ${offsetZ}])`, `  ${moduleName}();`],
    moduleName,
  );
}

/**
 * Resizes `scadCode` to exact target millimeter dimensions along one or more
 * axes, optionally locking aspect ratio uniformly to the provided target axis.
 */
export function applyScadResizeToMm(
  scadCode: string,
  currentSize: ScadVec3,
  targetMm: ScadTargetMm,
  lockAspect: boolean,
): string {
  assertNonEmptyScad(scadCode);
  assertPositiveDimension(currentSize.x, 'Current X size');
  assertPositiveDimension(currentSize.y, 'Current Y size');
  assertPositiveDimension(currentSize.z, 'Current Z size');

  if (targetMm.x === null && targetMm.y === null && targetMm.z === null) {
    throw new Error('At least one target millimeter dimension must be provided.');
  }

  if (targetMm.x !== null) {
    assertTargetMm(targetMm.x, 'Target X size');
  }
  if (targetMm.y !== null) {
    assertTargetMm(targetMm.y, 'Target Y size');
  }
  if (targetMm.z !== null) {
    assertTargetMm(targetMm.z, 'Target Z size');
  }

  if (lockAspect) {
    let ratio: number;
    if (targetMm.x !== null) {
      ratio = targetMm.x / currentSize.x;
    } else if (targetMm.y !== null) {
      ratio = targetMm.y / currentSize.y;
    } else {
      ratio = (targetMm.z as number) / currentSize.z;
    }
    return applyScadScale(scadCode, ratio, ratio, ratio);
  }

  const factorX = targetMm.x !== null ? targetMm.x / currentSize.x : 1;
  const factorY = targetMm.y !== null ? targetMm.y / currentSize.y : 1;
  const factorZ = targetMm.z !== null ? targetMm.z / currentSize.z : 1;
  return applyScadScale(scadCode, factorX, factorY, factorZ);
}

/**
 * Drills a vertical through-hole of `diameterMm` centered at `hitPoint` (raw
 * OpenSCAD coordinates) spanning from `modelBounds.minZ - 1` to
 * `modelBounds.maxZ + 1`.
 */
export function applyScadDrillHole(
  scadCode: string,
  hitPoint: ScadVec3,
  diameterMm: number,
  modelBounds: ScadZBounds,
): string {
  const cleanCode = assertNonEmptyScad(scadCode);
  assertFinite(hitPoint.x, 'Hole X coordinate');
  assertFinite(hitPoint.y, 'Hole Y coordinate');
  assertFinite(hitPoint.z, 'Hole Z coordinate');
  assertFinite(diameterMm, 'Hole diameter');
  if (diameterMm < MIN_HOLE_DIAMETER_MM || diameterMm > MAX_HOLE_DIAMETER_MM) {
    throw new Error(
      `Hole diameter must be between ${MIN_HOLE_DIAMETER_MM} mm and ${MAX_HOLE_DIAMETER_MM} mm.`,
    );
  }
  assertFinite(modelBounds.minZ, 'Model minZ');
  assertFinite(modelBounds.maxZ, 'Model maxZ');

  const height = modelBounds.maxZ - modelBounds.minZ;
  if (height <= 0) {
    throw new Error('Model maxZ must be greater than minZ.');
  }

  const moduleName = nextEditModuleName(cleanCode);
  const hx = formatScadNumber(hitPoint.x);
  const hy = formatScadNumber(hitPoint.y);
  const zStart = formatScadNumber(modelBounds.minZ - 1);
  const holeHeight = formatScadNumber(height + 2);
  const diamStr = formatScadNumber(diameterMm);

  return wrapWithTransform(
    cleanCode,
    [
      'difference() {',
      `  ${moduleName}();`,
      `  translate([${hx}, ${hy}, ${zStart}])`,
      `    cylinder(h = ${holeHeight}, d = ${diamStr}, $fn = 48);`,
      '}',
    ],
    moduleName,
  );
}

/**
 * Embosses (`union`) or debosses (`difference`) extruded 3D text centered at
 * `centerXY` on the top surface `topZ` (raw OpenSCAD coordinates).
 */
export function applyScadTextStamp(
  scadCode: string,
  label: string,
  mode: TextStampMode,
  fontSizeMm: number,
  depthMm: number,
  centerXY: ScadPoint2,
  topZ: number,
): string {
  const cleanCode = assertNonEmptyScad(scadCode);
  const cleanedLabel = stripNonBmpForTextStamp(label).trim();
  if (cleanedLabel.length === 0 || cleanedLabel.length > MAX_STAMP_LABEL_LENGTH) {
    throw new Error(`Text stamp label must be between 1 and ${MAX_STAMP_LABEL_LENGTH} characters.`);
  }

  assertFinite(fontSizeMm, 'Font size');
  if (fontSizeMm < MIN_STAMP_FONT_SIZE_MM || fontSizeMm > MAX_STAMP_FONT_SIZE_MM) {
    throw new Error(
      `Font size must be between ${MIN_STAMP_FONT_SIZE_MM} mm and ${MAX_STAMP_FONT_SIZE_MM} mm.`,
    );
  }
  assertFinite(depthMm, 'Stamp depth');
  if (depthMm < MIN_STAMP_DEPTH_MM || depthMm > MAX_STAMP_DEPTH_MM) {
    throw new Error(
      `Stamp depth must be between ${MIN_STAMP_DEPTH_MM} mm and ${MAX_STAMP_DEPTH_MM} mm.`,
    );
  }
  assertFinite(centerXY.x, 'Stamp X center');
  assertFinite(centerXY.y, 'Stamp Y center');
  assertFinite(topZ, 'Model topZ');

  const escapedLabel = escapeScadString(cleanedLabel);
  const cx = formatScadNumber(centerXY.x);
  const cy = formatScadNumber(centerXY.y);
  const fontSizeStr = formatScadNumber(fontSizeMm);
  const moduleName = nextEditModuleName(cleanCode);

  switch (mode) {
    case 'emboss': {
      const zOffset = formatScadNumber(topZ - 0.2);
      const extrudeHeight = formatScadNumber(depthMm + 0.2);
      return wrapWithTransform(
        cleanCode,
        [
          'union() {',
          `  ${moduleName}();`,
          `  translate([${cx}, ${cy}, ${zOffset}])`,
          `    linear_extrude(height = ${extrudeHeight})`,
          `      text("${escapedLabel}", size = ${fontSizeStr}, halign = "center", valign = "center");`,
          '}',
        ],
        moduleName,
      );
    }
    case 'deboss': {
      const zOffset = formatScadNumber(topZ - depthMm);
      const extrudeHeight = formatScadNumber(depthMm + 0.4);
      return wrapWithTransform(
        cleanCode,
        [
          'difference() {',
          `  ${moduleName}();`,
          `  translate([${cx}, ${cy}, ${zOffset}])`,
          `    linear_extrude(height = ${extrudeHeight})`,
          `      text("${escapedLabel}", size = ${fontSizeStr}, halign = "center", valign = "center");`,
          '}',
        ],
        moduleName,
      );
    }
  }
}
