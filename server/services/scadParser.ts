import type { CadStoredFormat } from './cadValidation';

const IMAGE_REFERENCE_PATTERN = /(?<![a-zA-Z0-9_./-])img_([1-9]\d*)\.png(?![a-zA-Z0-9_.-])/g;
const EXACT_CAD_ASSET_FILENAME = /^cad_([1-9]\d*)\.(stl|svg|dxf|off)$/;
const MAX_ASSET_ID = 2147483647;

interface CadAssetMatch {
  cadAssetId: number;
  extension: CadStoredFormat;
  startIndex: number;
  endIndex: number;
}

function parseMatchedCadExtension(raw: string): CadStoredFormat | null {
  switch (raw) {
    case 'stl':
      return 'stl';
    case 'svg':
      return 'svg';
    case 'dxf':
      return 'dxf';
    case 'off':
      return 'off';
    default:
      return null;
  }
}

// Anchored so only standalone `img_<id>.png` references match: path- or
// dot-prefixed names (`subdir/img_3.png`, `../img_4.png`, `.img_5.png`), names
// glued to other identifiers (`myimg_3.png`), invalid ids (`img_0.png`), and
// suffixed names (`img_7.png_backup`) must be left alone (and never rewritten).
// Ids beyond the Postgres integer max 2147483647 are ignored as well, so long
// digit runs can never collapse to Infinity or collide with real image ids.

// Builds a same-length copy of scadCode in which `//` line comments and
// `/* ... */` block comments are blanked out (replaced with spaces) while
// `"..."` string literals — including `\"` and `\\` escapes — are preserved
// verbatim. Commented-out references therefore never match, references inside
// real string arguments still do, and because blanking keeps every character
// index identical to the original, rewriteImageIds can splice replacements into
// the untouched source text (leaving comments and non-matching text as-is).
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

// Scans OpenSCAD code skipping `//` line comments and `/* ... */` block
// comments, and yields CAD asset matches only when `cad_<id>.<ext>` is the
// exact, complete content of a double-quoted string literal (`"cad_1.stl"`).
// Path-prefixed, directory-suffixed, escaped-quote, and unquoted identifier
// occurrences are ignored.
function findCadAssetMatches(scadCode: string): CadAssetMatch[] {
  const matches: CadAssetMatch[] = [];
  let index = 0;
  while (index < scadCode.length) {
    const char = scadCode[index];
    const next = index + 1 < scadCode.length ? scadCode[index + 1] : '';
    if (char === '/' && next === '/') {
      index += 2;
      while (index < scadCode.length && scadCode[index] !== '\n') {
        index += 1;
      }
    } else if (char === '/' && next === '*') {
      index += 2;
      while (index < scadCode.length) {
        if (scadCode[index] === '*' && index + 1 < scadCode.length && scadCode[index + 1] === '/') {
          index += 2;
          break;
        }
        index += 1;
      }
    } else if (char === '"') {
      const contentStart = index + 1;
      index += 1;
      while (index < scadCode.length && scadCode[index] !== '"') {
        if (scadCode[index] === '\\') {
          index += 2;
        } else {
          index += 1;
        }
      }
      if (index < scadCode.length && scadCode[index] === '"') {
        const contentEnd = index;
        const literalContent = scadCode.slice(contentStart, contentEnd);
        const matched = EXACT_CAD_ASSET_FILENAME.exec(literalContent);
        if (matched !== null) {
          const cadAssetId = Number(matched[1]);
          const extension = parseMatchedCadExtension(matched[2]);
          if (cadAssetId <= MAX_ASSET_ID && extension !== null) {
            matches.push({
              cadAssetId,
              extension,
              startIndex: contentStart,
              endIndex: contentEnd,
            });
          }
        }
        index += 1;
      }
    } else {
      index += 1;
    }
  }
  return matches;
}

export interface CadAssetReference {
  cadAssetId: number;
  extension: CadStoredFormat;
}

export class ScadParser {
  extractGeometryImageIds(scadCode: string): number[] {
    const masked = maskComments(scadCode);
    const imageIds: number[] = [];
    for (const match of masked.matchAll(IMAGE_REFERENCE_PATTERN)) {
      const imageId = Number(match[1]);
      if (imageId > MAX_ASSET_ID) {
        continue;
      }
      if (!imageIds.includes(imageId)) {
        imageIds.push(imageId);
      }
    }
    return imageIds;
  }

  rewriteImageIds(scadCode: string, idMap: Map<number, number>): string {
    // Matches are located on the comment-masked copy but spliced into the
    // original string, so comments and unmatched regions stay byte-identical.
    const masked = maskComments(scadCode);
    let rewritten = '';
    let copiedUpTo = 0;
    for (const match of masked.matchAll(IMAGE_REFERENCE_PATTERN)) {
      const imageId = Number(match[1]);
      if (imageId > MAX_ASSET_ID) {
        continue;
      }
      const replacement = idMap.get(imageId);
      if (replacement === undefined) {
        continue;
      }
      rewritten += scadCode.slice(copiedUpTo, match.index);
      rewritten += `img_${replacement}.png`;
      copiedUpTo = match.index + match[0].length;
    }
    rewritten += scadCode.slice(copiedUpTo);
    return rewritten;
  }

  extractGeometryCadAssets(scadCode: string): CadAssetReference[] {
    const references: CadAssetReference[] = [];
    const seenKeys = new Set<string>();
    for (const match of findCadAssetMatches(scadCode)) {
      // Deduplicate by (cadAssetId, extension) so referencing the same ID with
      // two different extensions keeps both and lets VersionModel reject the
      // mismatch cleanly.
      const key = `${match.cadAssetId}.${match.extension}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        references.push({ cadAssetId: match.cadAssetId, extension: match.extension });
      }
    }
    return references;
  }

  rewriteCadAssetIds(scadCode: string, idMap: Map<number, number>): string {
    let rewritten = '';
    let copiedUpTo = 0;
    for (const match of findCadAssetMatches(scadCode)) {
      const replacement = idMap.get(match.cadAssetId);
      if (replacement === undefined) {
        continue;
      }
      rewritten += scadCode.slice(copiedUpTo, match.startIndex);
      rewritten += `cad_${replacement}.${match.extension}`;
      copiedUpTo = match.endIndex;
    }
    rewritten += scadCode.slice(copiedUpTo);
    return rewritten;
  }
}
