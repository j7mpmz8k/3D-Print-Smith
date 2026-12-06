// Pure OpenSCAD template generation for lithophanes. Must stay in lockstep
// with the verified Milestone 2 spike formula (AGENTS.md pitfall #5 /
// ARCHITECTURE.md section 9): surface() maps pixels to [0..w-1] x [0..h-1],
// so the per-pixel scale factor divides by (pixels - 1), and invert=true
// needs the extra translate([0, 0, 100 - 100 / 255]) to land the relief
// inside [0..max_t]. Zero React imports, no DOM access — fully testable.

const MAX_IMAGE_ID = 2147483647;
const MAX_WIDTH_MM = 10000;
// formatMm rounds to 4 decimal places, so every emitted millimetre value must
// keep a margin above zero: anything smaller would round down to an invalid
// `0`, and a thickness range below it would collapse min_t == max_t.
const MIN_MM = 0.05;

function assertInteger(value: number, name: string, minimum: number): void {
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer of at least ${minimum}`);
  }
}

function formatMm(value: number): string {
  return Number(value.toFixed(4)).toString();
}

function surfaceLine(imageId: number, invert: boolean, indent: string): string {
  // invert=true: raw surface z spans [-100.608, +0.392], and the inner
  // translate shifts it to [-1, 100] before the thickness scaling.
  // invert=false: raw surface z already spans [-1, 100], so no inner
  // translate; in both cases the tiny dip below min_t is covered by the
  // base cube, keeping the unioned relief within [0..max_t].
  const innerTranslate = invert ? ' translate([0, 0, 100 - 100 / 255])' : '';
  return (
    `${indent}translate([0, 0, min_t]) scale([width / (img_w - 1), depth / (img_h - 1), (max_t - min_t) / 100])` +
    `${innerTranslate} surface(file = "img_${imageId}.png", invert = ${invert});`
  );
}

function reliefLines(
  imageId: number,
  invert: boolean,
  clipToMaxT: boolean,
  indent: string,
): string[] {
  if (!clipToMaxT) {
    return [surfaceLine(imageId, invert, indent), `${indent}cube([width, depth, min_t]);`];
  }
  // surface()'s bottom skirt sits one scaled unit below the relief, so a Z
  // scale larger than min_t would dip under the Z = 0 build plate; clipping
  // the relief against a max_t box keeps every vertex at or above zero.
  const inner = `${indent}  `;
  return [
    `${indent}intersection() {`,
    `${indent}  cube([width, depth, max_t]);`,
    `${indent}  union() {`,
    surfaceLine(imageId, invert, inner),
    `${inner}cube([width, depth, min_t]);`,
    `${indent}  }`,
    `${indent}}`,
  ];
}

function frameLines(): string[] {
  return [
    '  difference() {',
    '    cube([width + 2 * border, depth + 2 * border, max_t]);',
    '    translate([border, border, -0.1]) cube([width, depth, max_t + 0.2]);',
    '  }',
  ];
}

export interface LithophaneParams {
  widthMm: number;
  minThicknessMm: number;
  maxThicknessMm: number;
  invert: boolean;
  borderWidthMm: number;
}

/**
 * Generates OpenSCAD code that renders `img_<imageId>.png` as a lithophane
 * plate of `widthMm` millimetres wide (depth follows the pixel aspect ratio),
 * relief between `minThicknessMm` and `maxThicknessMm`, and an optional solid
 * outer border frame when `borderWidthMm` is greater than zero.
 */
export function generateLithophaneScad(
  imageId: number,
  pixelWidth: number,
  pixelHeight: number,
  params: LithophaneParams,
): string {
  assertInteger(imageId, 'imageId', 1);
  if (imageId > MAX_IMAGE_ID) {
    throw new Error('imageId exceeds the 32-bit integer range');
  }
  assertInteger(pixelWidth, 'pixelWidth', 2);
  assertInteger(pixelHeight, 'pixelHeight', 2);
  if (!Number.isFinite(params.widthMm) || params.widthMm < 1 || params.widthMm > MAX_WIDTH_MM) {
    throw new Error(`widthMm must be between 1 and ${MAX_WIDTH_MM} millimetres`);
  }
  if (!Number.isFinite(params.minThicknessMm) || params.minThicknessMm < MIN_MM) {
    throw new Error(`minThicknessMm must be at least ${MIN_MM} millimetres`);
  }
  if (
    !Number.isFinite(params.maxThicknessMm) ||
    params.maxThicknessMm - params.minThicknessMm < MIN_MM
  ) {
    throw new Error(`maxThicknessMm must exceed minThicknessMm by at least ${MIN_MM} millimetres`);
  }
  if (typeof params.invert !== 'boolean') {
    throw new Error('invert must be a boolean');
  }
  if (!Number.isFinite(params.borderWidthMm) || params.borderWidthMm < 0) {
    throw new Error('borderWidthMm must be zero or a positive number of millimetres');
  }
  if (params.borderWidthMm > 0 && params.borderWidthMm < MIN_MM) {
    throw new Error(`borderWidthMm must be zero or at least ${MIN_MM} millimetres`);
  }

  // Equal X/Y per-pixel scale factors keep pixels square: depth spans
  // (pixelHeight - 1) steps of the same size as the width's steps.
  const depthMm = (params.widthMm * (pixelHeight - 1)) / (pixelWidth - 1);
  if (!Number.isFinite(depthMm) || depthMm < MIN_MM) {
    throw new Error(`depthMm must be at least ${MIN_MM} millimetres`);
  }
  const clipToMaxT = (params.maxThicknessMm - params.minThicknessMm) / 100 > params.minThicknessMm;
  const hasBorder = params.borderWidthMm > 0;

  const lines: string[] = [];
  lines.push(`// PrintSmith lithophane (image ${imageId})`);
  lines.push(`width = ${formatMm(params.widthMm)};`);
  lines.push(`depth = ${formatMm(depthMm)};`);
  lines.push(`min_t = ${formatMm(params.minThicknessMm)};`);
  lines.push(`max_t = ${formatMm(params.maxThicknessMm)};`);
  if (hasBorder) {
    lines.push(`border = ${formatMm(params.borderWidthMm)};`);
  }
  lines.push(`img_w = ${pixelWidth};`);
  lines.push(`img_h = ${pixelHeight};`);
  lines.push('');
  lines.push('union() {');

  if (hasBorder) {
    lines.push('  translate([border, border, 0]) {');
    for (const line of reliefLines(imageId, params.invert, clipToMaxT, '    ')) {
      lines.push(line);
    }
    lines.push('  }');
    for (const line of frameLines()) {
      lines.push(line);
    }
  } else {
    for (const line of reliefLines(imageId, params.invert, clipToMaxT, '  ')) {
      lines.push(line);
    }
  }

  lines.push('}');
  return `${lines.join('\n')}\n`;
}
