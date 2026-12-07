// UTF-8 text file reading and security/structural validation for native
// text-based CAD formats (.svg, .dxf, .off). Zero React imports.

import { MAX_STL_TRIANGLES, type BinaryStlMetrics } from './cadStlBinary';

const MAX_OFF_VERTICES = 500000;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;
const SVG_FORBIDDEN_TAG_PATTERN =
  /<\s*(?:[a-z0-9_-]+:)?(?:script|foreignobject|iframe|embed|object|animate|animatemotion|animatetransform|set|a|audio|video|feimage|style)\b/i;
const SVG_DOCTYPE_ENTITY_PATTERN = /<!\s*(?:doctype|entity)\b/i;
const SVG_XML_STYLESHEET_PATTERN = /<\?\s*xml-stylesheet\b/i;
const SVG_EVENT_HANDLER_PATTERN = /\bon[a-z]+\s*=/i;
const SVG_HREF_ATTR_PATTERN = /\b(?:[a-z0-9_-]+:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const SVG_LOCAL_HREF_PATTERN = /^#[A-Za-z0-9_.:-]+$/;
const SVG_CSS_URL_PATTERN = /\burl\s*\(\s*([^)]*)\)/gi;
const ALLOWED_OFF_HEADERS = new Set<string>(['OFF', 'COFF', 'NOFF', 'STOFF']);

function stripAsciiControlAndWhitespace(text: string): string {
  let result = '';
  for (const char of text) {
    const code = char.charCodeAt(0);
    if (code <= 0x20 || code === 0x7f) {
      continue;
    }
    result += char;
  }
  return result;
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));?/gi, (full, hex, dec, named) => {
    if (typeof hex === 'string') {
      const codePoint = parseInt(hex, 16);
      if (Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
        return String.fromCodePoint(codePoint);
      }
      return full;
    }
    if (typeof dec === 'string') {
      const codePoint = parseInt(dec, 10);
      if (Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff) {
        return String.fromCodePoint(codePoint);
      }
      return full;
    }
    if (typeof named === 'string') {
      switch (named.toLowerCase()) {
        case 'colon':
          return ':';
        case 'tab':
          return '\t';
        case 'newline':
          return '\n';
        case 'amp':
          return '&';
        case 'lt':
          return '<';
        case 'gt':
          return '>';
        case 'quot':
          return '"';
        case 'apos':
          return "'";
        default:
          return full;
      }
    }
    return full;
  });
}

function skipAsciiWhitespace(text: string, start: number): number {
  let pos = start;
  while (pos < text.length) {
    const code = text.charCodeAt(pos);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) {
      break;
    }
    pos += 1;
  }
  return pos;
}

function hasSvgRootElement(text: string): boolean {
  let pos = skipAsciiWhitespace(text, 0);
  if (text.slice(pos, pos + 5).toLowerCase() === '<?xml') {
    const nextCode = pos + 5 < text.length ? text.charCodeAt(pos + 5) : 0;
    if (nextCode === 0x20 || nextCode === 0x09 || nextCode === 0x0a || nextCode === 0x0d) {
      const piEnd = text.indexOf('?>', pos + 5);
      if (piEnd === -1) {
        return false;
      }
      pos = piEnd + 2;
    }
  }
  while (pos < text.length) {
    pos = skipAsciiWhitespace(text, pos);
    if (!text.startsWith('<!--', pos)) {
      break;
    }
    const commentEnd = text.indexOf('-->', pos + 4);
    if (commentEnd === -1) {
      return false;
    }
    pos = commentEnd + 3;
  }
  pos = skipAsciiWhitespace(text, pos);
  return /^<svg[\s>/]/i.test(text.slice(pos, pos + 5));
}

function stripOptionalCssQuotes(rawTarget: string): string {
  const trimmed = rawTarget.trim();
  if (
    trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"'))
      || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function hasDisallowedSvgCssUrl(text: string): boolean {
  for (const match of text.matchAll(SVG_CSS_URL_PATTERN)) {
    const rawTarget = match[1] !== undefined ? match[1] : '';
    const target = stripOptionalCssQuotes(decodeXmlEntities(rawTarget));
    if (!SVG_LOCAL_HREF_PATTERN.test(target)) {
      return true;
    }
  }
  return false;
}

function parseNonNegativeInt(token: string, errorMessage: string): number {
  if (!NON_NEGATIVE_INT_PATTERN.test(token)) {
    throw new Error(errorMessage);
  }
  const value = Number(token);
  if (!Number.isSafeInteger(value)) {
    throw new Error(errorMessage);
  }
  return value;
}

export async function readUtf8Text(file: File, maxBytes: number, label: string): Promise<string> {
  if (file.size > maxBytes) {
    const maxMb = Math.round(maxBytes / (1024 * 1024));
    throw new Error(`${label} exceeds the ${maxMb} MB limit.`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  for (const byte of bytes) {
    if (byte === 0) {
      throw new Error(`${label} contains binary NUL bytes and cannot be read as text.`);
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${label} is not valid UTF-8 text.`);
  }
}

export function validateSvgText(svgText: string): void {
  const withoutBom = svgText.startsWith('\uFEFF') ? svgText.slice(1) : svgText;
  if (!hasSvgRootElement(withoutBom)) {
    throw new Error('SVG file is missing a root <svg> element.');
  }
  if (SVG_DOCTYPE_ENTITY_PATTERN.test(withoutBom)) {
    throw new Error('SVG file contains disallowed DOCTYPE or ENTITY declarations.');
  }
  if (
    SVG_FORBIDDEN_TAG_PATTERN.test(withoutBom)
    || SVG_EVENT_HANDLER_PATTERN.test(withoutBom)
    || SVG_XML_STYLESHEET_PATTERN.test(withoutBom)
  ) {
    throw new Error('SVG file contains disallowed script or embedded HTML content.');
  }

  const decoded = decodeXmlEntities(withoutBom);
  const compactDecoded = stripAsciiControlAndWhitespace(decoded).toLowerCase();
  if (
    compactDecoded.includes('javascript:')
    || compactDecoded.includes('vbscript:')
    || compactDecoded.includes('data:text/html')
    || compactDecoded.includes('data:image/svg+xml')
    || compactDecoded.includes('data:application/xhtml+xml')
  ) {
    throw new Error('SVG file contains disallowed script or active URI content.');
  }

  if (hasDisallowedSvgCssUrl(withoutBom) || hasDisallowedSvgCssUrl(decoded)) {
    throw new Error('SVG file contains disallowed external or active url() references.');
  }

  for (const match of withoutBom.matchAll(SVG_HREF_ATTR_PATTERN)) {
    let rawHref = '';
    if (match[1] !== undefined) {
      rawHref = match[1];
    } else if (match[2] !== undefined) {
      rawHref = match[2];
    } else if (match[3] !== undefined) {
      rawHref = match[3];
    }
    const decodedHref = decodeXmlEntities(rawHref).trim();
    if (!SVG_LOCAL_HREF_PATTERN.test(decodedHref)) {
      throw new Error('SVG file contains disallowed external or active href references.');
    }
  }
}

export function validateDxfText(dxfText: string): void {
  const lines = dxfText.split(/\r?\n/);
  let sectionLineIndex = -1;
  let eofLineIndex = -1;
  for (const [index, rawLine] of lines.entries()) {
    const trimmed = rawLine.trim().toUpperCase();
    if (trimmed === 'SECTION' && sectionLineIndex === -1) {
      sectionLineIndex = index;
    } else if (trimmed === 'EOF') {
      eofLineIndex = index;
    }
  }
  if (sectionLineIndex === -1 || eofLineIndex <= sectionLineIndex) {
    throw new Error('DXF file is missing required SECTION/EOF markers.');
  }
}

export function validateAndInspectOffText(offText: string): BinaryStlMetrics {
  const cleanLines: string[] = [];
  for (const rawLine of offText.split(/\r?\n/)) {
    const hashIndex = rawLine.indexOf('#');
    const withoutComment = hashIndex >= 0 ? rawLine.slice(0, hashIndex) : rawLine;
    const trimmed = withoutComment.trim();
    if (trimmed.length > 0) {
      cleanLines.push(trimmed);
    }
  }

  if (cleanLines.length === 0) {
    throw new Error('OFF file is incomplete or empty.');
  }

  const headerTokens = cleanLines[0].split(/\s+/);
  if (!ALLOWED_OFF_HEADERS.has(headerTokens[0])) {
    throw new Error('OFF file must start with a valid OFF header.');
  }

  let countTokens: string[];
  let dataStartLine: number;
  if (headerTokens.length === 1) {
    if (cleanLines.length < 2) {
      throw new Error('OFF header is missing vertex, face, and edge counts.');
    }
    countTokens = cleanLines[1].split(/\s+/);
    dataStartLine = 2;
  } else if (headerTokens.length === 4) {
    countTokens = [headerTokens[1], headerTokens[2], headerTokens[3]];
    dataStartLine = 1;
  } else {
    throw new Error('OFF file has an invalid header.');
  }

  if (countTokens.length !== 3) {
    throw new Error('OFF header must specify vertex, face, and edge counts.');
  }

  const vertexCount = parseNonNegativeInt(countTokens[0], 'OFF header has invalid vertex count.');
  const faceCount = parseNonNegativeInt(countTokens[1], 'OFF header has invalid face count.');
  parseNonNegativeInt(countTokens[2], 'OFF header has invalid edge count.');

  if (vertexCount < 3 || vertexCount > MAX_OFF_VERTICES) {
    throw new Error(`OFF vertex count must be between 3 and ${MAX_OFF_VERTICES}.`);
  }
  if (faceCount < 1 || faceCount > MAX_STL_TRIANGLES) {
    throw new Error(`OFF face count must be between 1 and ${MAX_STL_TRIANGLES}.`);
  }
  if (cleanLines.length !== dataStartLine + vertexCount + faceCount) {
    throw new Error('OFF file line count does not match declared vertex and face counts.');
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  let lineIndex = dataStartLine;
  const vertexEndLine = lineIndex + vertexCount;
  while (lineIndex < vertexEndLine) {
    const parts = cleanLines[lineIndex].split(/\s+/);
    if (parts.length < 3) {
      throw new Error('OFF file contains a malformed vertex line.');
    }
    const vx = Number(parts[0]);
    const vy = Number(parts[1]);
    const vz = Number(parts[2]);
    if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) {
      throw new Error('OFF file contains non-finite vertex coordinates.');
    }
    if (vx < minX) {
      minX = vx;
    }
    if (vy < minY) {
      minY = vy;
    }
    if (vz < minZ) {
      minZ = vz;
    }
    if (vx > maxX) {
      maxX = vx;
    }
    if (vy > maxY) {
      maxY = vy;
    }
    if (vz > maxZ) {
      maxZ = vz;
    }
    lineIndex += 1;
  }

  let triangleCount = 0;
  const faceEndLine = vertexEndLine + faceCount;
  while (lineIndex < faceEndLine) {
    const parts = cleanLines[lineIndex].split(/\s+/);
    if (parts.length < 4) {
      throw new Error('OFF file contains a malformed face line.');
    }
    const faceVertexCount = parseNonNegativeInt(parts[0], 'OFF file contains a malformed face line.');
    if (faceVertexCount < 3 || parts.length < faceVertexCount + 1) {
      throw new Error('OFF file contains a malformed face line.');
    }
    let idxPos = 1;
    while (idxPos <= faceVertexCount) {
      const vertexIndex = parseNonNegativeInt(
        parts[idxPos],
        'OFF file contains an invalid vertex index.',
      );
      if (vertexIndex >= vertexCount) {
        throw new Error('OFF file contains an out-of-range vertex index.');
      }
      idxPos += 1;
    }
    triangleCount += faceVertexCount - 2;
    if (triangleCount > MAX_STL_TRIANGLES) {
      throw new Error(`OFF file triangle count exceeds ${MAX_STL_TRIANGLES} triangles.`);
    }
    lineIndex += 1;
  }

  const sizeX = maxX - minX;
  const sizeY = maxY - minY;
  const sizeZ = maxZ - minZ;
  if (!Number.isFinite(sizeX) || !Number.isFinite(sizeY) || !Number.isFinite(sizeZ)) {
    throw new Error('OFF mesh bounds exceed finite limits.');
  }

  return {
    triangleCount,
    sizeX,
    sizeY,
    sizeZ,
    bboxMin: [minX, minY, minZ],
    bboxMax: [maxX, maxY, maxZ],
  };
}
