// Non-destructive OpenSCAD geometric transform wrappers (rotate, scale,
// mirror, and Z-plane cut). Each transform wraps the existing source inside a
// unique `__ps_edit_<N>()` module so repeated edits nest safely without
// variable or module name collisions. Zero React imports.

import {
  advanceScadScannerLine,
  createScadScanner,
  isScadParamLine,
} from './scadParams';

const EDIT_MODULE_PATTERN = /\b__ps_edit_(\d+)\b/g;
const DIRECTIVE_LINE_PATTERN = /^\s*(?:use|include)\s*<[^>\r\n]+>\s*;?(?:\s*\/\/.*)?\s*$/;
const MIN_SCALE_FACTOR = 0.0001;
const MIN_PLANE_CUT_MARGIN_MM = 0.001;

interface PlaneCutBounds {
  minZ: number;
  maxZ: number;
  maxExtent: number;
}

function formatScadNumber(value: number): string {
  const rounded = Number(value.toFixed(4));
  if (Object.is(rounded, -0)) {
    return '0';
  }
  return rounded.toString();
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

function splitHoistedHeader(scadCode: string): { headerLines: string[]; bodyCode: string } {
  const lines = scadCode.split(/\r?\n/);
  const scanner = createScadScanner();
  const directives: string[] = [];
  const params: string[] = [];
  const bodyLines: string[] = [];

  for (const line of lines) {
    const atRootScope =
      scanner.braceDepth === 0 && !scanner.inBlockComment && !scanner.inString;
    if (atRootScope && DIRECTIVE_LINE_PATTERN.test(line)) {
      directives.push(line.trim());
    } else if (atRootScope && isScadParamLine(line)) {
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

  const fx = formatScadNumber(factorX);
  const fy = formatScadNumber(factorY);
  const fz = formatScadNumber(factorZ);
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
