// Comment-aware extraction of `cad_<id>.(stl|svg|dxf|off)` references in
// OpenSCAD code. Mirrors client/src/lib/scadImageRefs.ts and
// server/services/scadParser.ts so the client only prefetches CAD assets that
// are live outside comments, anchored against path/dot prefixes, and within
// the 32-bit PostgreSQL integer range. Zero React imports.

interface CadAssetRef {
  cadAssetId: number;
  filename: string;
}

const CAD_REF_PATTERN =
  /(?<![a-zA-Z0-9_./-])cad_([1-9]\d*)\.(stl|svg|dxf|off)(?![a-zA-Z0-9_.-])/g;
const MAX_CAD_ASSET_ID = 2147483647;

// Same-length comment masking: `//` line comments and `/* ... */` block
// comments are blanked out while `"..."` string literals (with `\"` / `\\`
// escapes) are preserved verbatim.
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

/**
 * Returns every live `cad_<id>.(stl|svg|dxf|off)` reference in comment-masked
 * order, deduplicated by filename and bounded to the 32-bit id range.
 */
export function extractCadAssetReferences(scadCode: string): CadAssetRef[] {
  const masked = maskComments(scadCode);
  const seen = new Set<string>();
  const refs: CadAssetRef[] = [];

  for (const match of masked.matchAll(CAD_REF_PATTERN)) {
    const cadAssetId = Number(match[1]);
    const extension = match[2];
    const filename = `cad_${cadAssetId}.${extension}`;
    if (cadAssetId > MAX_CAD_ASSET_ID || seen.has(filename)) {
      continue;
    }
    seen.add(filename);
    refs.push({ cadAssetId, filename });
  }

  return refs;
}
