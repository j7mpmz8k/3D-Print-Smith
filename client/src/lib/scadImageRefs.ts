// Comment-aware extraction and rewriting of `img_<id>.png` references in
// OpenSCAD code. Must stay in lockstep with server/services/scadParser.ts so
// the client only treats references as live that the server also derives:
// anchored against path/dot prefixes (`subdir/img_3.png`), glued identifiers
// (`myimg_3.png`), invalid ids (`img_0.png`), suffixed names
// (`img_7.png_backup`), and ids beyond the Postgres integer max 2147483647.
// React-free module shared by OpenScadRenderer (asset prefetch) and
// ImagePanel ("Use in model" rewrites).

interface ImageRef {
  imageId: number;
  filename: string;
}

interface ScadRewriteResult {
  scadCode: string;
  replacedCount: number;
}

interface HeaderReplacement {
  start: number;
  end: number;
  text: string;
}

const IMAGE_REF_PATTERN = /(?<![a-zA-Z0-9_./-])img_([1-9]\d*)\.png(?![a-zA-Z0-9_.-])/g;
const MAX_IMAGE_ID = 2147483647;

// PrintSmith lithophane template header lines (see lithophaneGenerator.ts).
// A header rewrite only applies when ALL four markers exist, so arbitrary
// user SCAD that happens to declare `width = ...;` is never touched.
const IMG_W_PATTERN = /(?<![a-zA-Z0-9_.])img_w\s*=\s*(\d+(?:\.\d+)?)\s*;/g;
const IMG_H_PATTERN = /(?<![a-zA-Z0-9_.])img_h\s*=\s*(\d+(?:\.\d+)?)\s*;/g;
const WIDTH_PATTERN = /(?<![a-zA-Z0-9_.])width\s*=\s*(\d+(?:\.\d+)?)\s*;/g;
const DEPTH_PATTERN = /(?<![a-zA-Z0-9_.])depth\s*=\s*(\d+(?:\.\d+)?)\s*;/g;

// Same-length comment masking, identical to ScadParser: `//` line comments and
// `/* ... */` block comments are blanked out while `"..."` string literals
// (with `\"` / `\\` escapes) are preserved verbatim, so commented-out image
// references are never matched and match indices stay aligned with the
// original scadCode.
function maskComments(scadCode: string): string {
  const chars = scadCode.split('');
  let index = 0;
  while (index < chars.length) {
    const char = chars[index];
    const next = index + 1 < chars.length ? chars[index + 1] : '';
    if (char === '/' && next === '/') {
      while (index < chars.length && chars[index] !== '\n') {
        chars[index] = ' ';
        index += 1;
      }
    } else if (char === '/' && next === '*') {
      chars[index] = ' ';
      chars[index + 1] = ' ';
      index += 2;
      while (index < chars.length) {
        if (chars[index] === '*' && index + 1 < chars.length && chars[index + 1] === '/') {
          chars[index] = ' ';
          chars[index + 1] = ' ';
          index += 2;
          break;
        }
        if (chars[index] !== '\n') {
          chars[index] = ' ';
        }
        index += 1;
      }
    } else if (char === '"') {
      index += 1;
      while (index < chars.length && chars[index] !== '"') {
        if (chars[index] === '\\') {
          index += 1;
        }
        index += 1;
      }
      index += 1;
    } else {
      index += 1;
    }
  }
  return chars.join('');
}

function firstMatch(masked: string, pattern: RegExp): RegExpMatchArray | null {
  for (const match of masked.matchAll(pattern)) {
    return match;
  }
  return null;
}

function buildReplacement(match: RegExpMatchArray, text: string): HeaderReplacement | null {
  if (match.index === undefined) {
    return null;
  }
  return { start: match.index, end: match.index + match[0].length, text: text };
}

// Matches lithophaneGenerator's formatMm so rewritten headers keep the
// template's canonical number formatting.
function formatScadNumber(value: number): string {
  return Number(value.toFixed(4)).toString();
}

/**
 * Rewrites the `img_w`, `img_h`, and `depth` header lines of a PrintSmith
 * lithophane template to match a replacement image's pixel dimensions, keeping
 * per-pixel scale square after cropped or resized edits. Returns the code
 * unchanged unless every lithophane header marker (`img_w`, `img_h`, `width`,
 * `depth`) is present outside comments and strings.
 */
export function updateLithophaneHeaderDimensions(
  scadCode: string,
  newImageWidth: number,
  newImageHeight: number,
): string {
  const masked = maskComments(scadCode);
  const imgWMatch = firstMatch(masked, IMG_W_PATTERN);
  const imgHMatch = firstMatch(masked, IMG_H_PATTERN);
  const widthMatch = firstMatch(masked, WIDTH_PATTERN);
  const depthMatch = firstMatch(masked, DEPTH_PATTERN);
  if (imgWMatch === null || imgHMatch === null || widthMatch === null || depthMatch === null) {
    return scadCode;
  }
  if (newImageWidth < 2 || newImageHeight < 2) {
    return scadCode;
  }

  const widthMm = Number(widthMatch[1]);
  if (!Number.isFinite(widthMm) || widthMm <= 0) {
    return scadCode;
  }
  const depthMm = (widthMm * (newImageHeight - 1)) / (newImageWidth - 1);

  const imgWReplacement = buildReplacement(imgWMatch, `img_w = ${newImageWidth};`);
  const imgHReplacement = buildReplacement(imgHMatch, `img_h = ${newImageHeight};`);
  const depthReplacement = buildReplacement(depthMatch, `depth = ${formatScadNumber(depthMm)};`);
  if (imgWReplacement === null || imgHReplacement === null || depthReplacement === null) {
    return scadCode;
  }

  // Splice from the back so earlier match indices stay valid.
  const replacements = [imgWReplacement, imgHReplacement, depthReplacement];
  replacements.sort((first, second) => second.start - first.start);
  let rewritten = scadCode;
  for (const replacement of replacements) {
    rewritten =
      rewritten.slice(0, replacement.start) + replacement.text + rewritten.slice(replacement.end);
  }
  return rewritten;
}

/**
 * Returns every live `img_<id>.png` reference in comment-masked order,
 * deduplicated and bounded to the 32-bit id range the server accepts.
 */
export function extractImageReferences(scadCode: string): ImageRef[] {
  const masked = maskComments(scadCode);
  const seen = new Set<number>();
  const refs: ImageRef[] = [];
  for (const match of masked.matchAll(IMAGE_REF_PATTERN)) {
    const imageId = Number(match[1]);
    if (imageId > MAX_IMAGE_ID || seen.has(imageId)) {
      continue;
    }
    seen.add(imageId);
    refs.push({ imageId: imageId, filename: `img_${imageId}.png` });
  }
  return refs;
}

/**
 * Replaces every live `img_<oldImageId>.png` reference with
 * `img_<newImageId>.png` and, on PrintSmith lithophane templates, updates the
 * `img_w` / `img_h` / `depth` headers to the replacement image's dimensions.
 * Commented-out references are never rewritten.
 */
export function replaceGeometryImageId(
  scadCode: string,
  oldImageId: number,
  newImageId: number,
  newImageWidth: number,
  newImageHeight: number,
): ScadRewriteResult {
  const masked = maskComments(scadCode);
  let rewritten = '';
  let copiedUpTo = 0;
  let replacedCount = 0;

  for (const match of masked.matchAll(IMAGE_REF_PATTERN)) {
    const matchedId = Number(match[1]);
    if (matchedId > MAX_IMAGE_ID || matchedId !== oldImageId) {
      continue;
    }
    if (match.index === undefined) {
      continue;
    }
    rewritten += scadCode.slice(copiedUpTo, match.index);
    rewritten += `img_${newImageId}.png`;
    copiedUpTo = match.index + match[0].length;
    replacedCount += 1;
  }

  rewritten += scadCode.slice(copiedUpTo);
  if (replacedCount === 0) {
    return { scadCode: scadCode, replacedCount: replacedCount };
  }
  return {
    scadCode: updateLithophaneHeaderDimensions(rewritten, newImageWidth, newImageHeight),
    replacedCount: replacedCount,
  };
}
