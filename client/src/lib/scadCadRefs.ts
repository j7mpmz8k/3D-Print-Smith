// Comment-aware extraction of exact `"cad_<id>.(stl|svg|dxf|off)"` string
// literals in OpenSCAD code. Shares maskComments with scadImageRefs.ts and
// mirrors server/services/scadParser.ts so only live double-quoted virtual-FS
// filenames within the 32-bit PostgreSQL integer range are prefetched.
// Zero React imports.

import { maskComments } from './scadImageRefs';

interface CadAssetRef {
  cadAssetId: number;
  filename: string;
}

const CAD_LITERAL_PATTERN = /^cad_([1-9]\d*)\.(stl|svg|dxf|off)$/;
const MAX_CAD_ASSET_ID = 2147483647;

/**
 * Returns every live double-quoted `"cad_<id>.(stl|svg|dxf|off)"` string
 * literal in comment-masked order, deduplicated by filename and bounded to the
 * 32-bit id range.
 */
export function extractCadAssetReferences(scadCode: string): CadAssetRef[] {
  const masked = maskComments(scadCode);
  const seen = new Set<string>();
  const refs: CadAssetRef[] = [];

  let index = 0;
  while (index < masked.length) {
    if (masked[index] !== '"') {
      index += 1;
      continue;
    }
    index += 1;
    const literalStart = index;
    let closed = false;
    while (index < masked.length) {
      const char = masked[index];
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === '"') {
        closed = true;
        break;
      }
      index += 1;
    }
    if (!closed) {
      break;
    }
    const literal = masked.slice(literalStart, index);
    index += 1;

    const match = CAD_LITERAL_PATTERN.exec(literal);
    if (match === null) {
      continue;
    }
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
