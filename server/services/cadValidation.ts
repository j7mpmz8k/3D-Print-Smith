import { BadRequestError } from '../errors';

const STL_HEADER_BYTES = 84;
const STL_TRIANGLE_BYTES = 50;
const MAX_MESH_TRIANGLES = 500000;
const MAX_OFF_VERTICES = 500000;
const NON_NEGATIVE_INT_PATTERN = /^\d+$/;

const ALLOWED_SOURCE_FORMATS = [
  'stl',
  'obj',
  'ply',
  '3mf',
  'glb',
  'gltf',
  'amf',
  'dae',
  'off',
  'svg',
  'dxf',
  'step',
  'stp',
  'iges',
  'igs',
  'brep',
];

const ALLOWED_OFF_HEADERS = ['OFF', 'COFF', 'NOFF', 'STOFF'];

const SVG_FORBIDDEN_PATTERNS = [
  /<\s*(?:[a-z0-9_-]+:)?(?:script|foreignobject|iframe|embed|object|animate|animatemotion|animatetransform|set|a|audio|video|feimage|style)\b/i,
  /<!\s*(?:doctype|entity)\b/i,
  /<\?\s*xml-stylesheet\b/i,
  /\bon[a-z]+\s*=/i,
];
const SVG_HREF_ATTRIBUTE_PATTERN =
  /\b(?:[a-z0-9_-]+:)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const SVG_LOCAL_FRAGMENT_PATTERN = /^#[A-Za-z0-9_.:-]+$/;
const SVG_CSS_URL_PATTERN = /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))/gi;
const SVG_DISALLOWED_SCHEME_PATTERN =
  /(?:javascript:|vbscript:|data:text\/html|data:image\/svg\+xml|data:application\/xhtml\+xml|@import)/i;

interface ValidatedCadAsset {
  storedFormat: CadStoredFormat;
  mimeType: string;
  triangleCount: number;
  bboxMinX: number;
  bboxMinY: number;
  bboxMinZ: number;
  bboxMaxX: number;
  bboxMaxY: number;
  bboxMaxZ: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
}

function decodeXmlCodePoint(rawValue: string, radix: number): string {
  const codePoint = Number.parseInt(rawValue, radix);
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
    return '';
  }
  return String.fromCodePoint(codePoint);
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);?/gi, (_match, hex: string) => decodeXmlCodePoint(hex, 16))
    .replace(/&#(\d+);?/g, (_match, dec: string) => decodeXmlCodePoint(dec, 10))
    .replace(/&(colon|tab|newline);/gi, (_match, name: string) => {
      switch (name.toLowerCase()) {
        case 'colon':
          return ':';
        case 'tab':
          return '\t';
        case 'newline':
          return '\n';
        default:
          return '';
      }
    });
}

function stripAsciiControlAndWhitespace(text: string): string {
  const chunks: string[] = [];
  let runStart = 0;
  let index = 0;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) {
      if (index > runStart) {
        chunks.push(text.slice(runStart, index));
      }
      runStart = index + 1;
    }
    index += 1;
  }
  if (runStart < text.length) {
    chunks.push(text.slice(runStart));
  }
  return chunks.join('');
}

function isAsciiWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

function skipAsciiWhitespace(text: string, startIndex: number): number {
  let pos = startIndex;
  while (pos < text.length && isAsciiWhitespaceCode(text.charCodeAt(pos))) {
    pos += 1;
  }
  return pos;
}

// Deterministic O(n) prolog/comment scanner: avoids regex backtracking on
// adversarial repeated comment sequences while accepting optional <?xml ...?>
// and <!-- ... --> headers before the <svg> root tag.
function hasSvgRootElement(text: string): boolean {
  let pos = skipAsciiWhitespace(text, 0);
  if (
    text.slice(pos, pos + 5).toLowerCase() === '<?xml' &&
    pos + 5 < text.length &&
    isAsciiWhitespaceCode(text.charCodeAt(pos + 5))
  ) {
    const closeIndex = text.indexOf('?>', pos + 5);
    if (closeIndex === -1) {
      return false;
    }
    pos = closeIndex + 2;
  }

  while (pos < text.length) {
    pos = skipAsciiWhitespace(text, pos);
    if (text.startsWith('<!--', pos)) {
      const endComment = text.indexOf('-->', pos + 4);
      if (endComment === -1) {
        return false;
      }
      pos = endComment + 3;
      continue;
    }
    break;
  }

  return /^<svg[\s>/]/i.test(text.slice(pos, pos + 6));
}

function hasDisallowedSvgHref(text: string): boolean {
  for (const match of text.matchAll(SVG_HREF_ATTRIBUTE_PATTERN)) {
    let rawHref = '';
    if (match[1] !== undefined) {
      rawHref = match[1];
    } else if (match[2] !== undefined) {
      rawHref = match[2];
    } else if (match[3] !== undefined) {
      rawHref = match[3];
    }
    const compact = stripAsciiControlAndWhitespace(decodeXmlEntities(rawHref));
    if (!SVG_LOCAL_FRAGMENT_PATTERN.test(compact)) {
      return true;
    }
  }
  return false;
}

function hasDisallowedSvgCssUrl(decodedText: string): boolean {
  for (const match of decodedText.matchAll(SVG_CSS_URL_PATTERN)) {
    let rawTarget = '';
    if (match[1] !== undefined) {
      rawTarget = match[1];
    } else if (match[2] !== undefined) {
      rawTarget = match[2];
    } else if (match[3] !== undefined) {
      rawTarget = match[3];
    }
    const compact = stripAsciiControlAndWhitespace(rawTarget);
    if (!SVG_LOCAL_FRAGMENT_PATTERN.test(compact)) {
      return true;
    }
  }
  return false;
}

function decodeStrictUtf8(buffer: Buffer, label: string): string {
  if (buffer.byteLength === 0) {
    throw new BadRequestError(`${label} file must not be empty`);
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text: string;
  try {
    text = decoder.decode(buffer);
  } catch {
    throw new BadRequestError(`${label} file must be valid UTF-8 text`);
  }
  if (text.includes('\u0000')) {
    throw new BadRequestError(`${label} file must not contain NUL bytes`);
  }
  if (text.trim().length === 0) {
    throw new BadRequestError(`${label} file must not be empty`);
  }
  return text;
}

function validateStlBuffer(buffer: Buffer): ValidatedCadAsset {
  if (buffer.byteLength < STL_HEADER_BYTES) {
    throw new BadRequestError('Invalid binary STL file');
  }
  const triangleCount = buffer.readUInt32LE(80);
  if (triangleCount < 1) {
    throw new BadRequestError('STL mesh must contain at least 1 triangle');
  }
  if (triangleCount > MAX_MESH_TRIANGLES) {
    throw new BadRequestError(`STL mesh exceeds maximum of ${MAX_MESH_TRIANGLES} triangles`);
  }
  const expectedBytes = STL_HEADER_BYTES + triangleCount * STL_TRIANGLE_BYTES;
  if (buffer.byteLength !== expectedBytes) {
    throw new BadRequestError('Invalid binary STL file length');
  }

  let bboxMinX = Infinity;
  let bboxMinY = Infinity;
  let bboxMinZ = Infinity;
  let bboxMaxX = -Infinity;
  let bboxMaxY = -Infinity;
  let bboxMaxZ = -Infinity;

  let triangleIndex = 0;
  while (triangleIndex < triangleCount) {
    const baseOffset = STL_HEADER_BYTES + triangleIndex * STL_TRIANGLE_BYTES;
    const nx = buffer.readFloatLE(baseOffset);
    const ny = buffer.readFloatLE(baseOffset + 4);
    const nz = buffer.readFloatLE(baseOffset + 8);
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
      throw new BadRequestError('STL file contains invalid non-finite normal values');
    }
    let vertexIndex = 0;
    while (vertexIndex < 3) {
      const vertexOffset = baseOffset + 12 + vertexIndex * 12;
      const x = buffer.readFloatLE(vertexOffset);
      const y = buffer.readFloatLE(vertexOffset + 4);
      const z = buffer.readFloatLE(vertexOffset + 8);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new BadRequestError('STL mesh contains non-finite vertex coordinates');
      }
      if (x < bboxMinX) {
        bboxMinX = x;
      }
      if (y < bboxMinY) {
        bboxMinY = y;
      }
      if (z < bboxMinZ) {
        bboxMinZ = z;
      }
      if (x > bboxMaxX) {
        bboxMaxX = x;
      }
      if (y > bboxMaxY) {
        bboxMaxY = y;
      }
      if (z > bboxMaxZ) {
        bboxMaxZ = z;
      }
      vertexIndex += 1;
    }
    triangleIndex += 1;
  }

  const sizeX = bboxMaxX - bboxMinX;
  const sizeY = bboxMaxY - bboxMinY;
  const sizeZ = bboxMaxZ - bboxMinZ;
  if (!Number.isFinite(sizeX) || !Number.isFinite(sizeY) || !Number.isFinite(sizeZ)) {
    throw new BadRequestError('STL mesh bounds exceed finite limits');
  }
  if (sizeX === 0 && sizeY === 0 && sizeZ === 0) {
    throw new BadRequestError('STL mesh has zero size');
  }

  return {
    storedFormat: 'stl',
    mimeType: 'model/stl',
    triangleCount,
    bboxMinX,
    bboxMinY,
    bboxMinZ,
    bboxMaxX,
    bboxMaxY,
    bboxMaxZ,
    sizeX,
    sizeY,
    sizeZ,
  };
}

function validateSvgBuffer(buffer: Buffer): ValidatedCadAsset {
  const rawText = decodeStrictUtf8(buffer, 'SVG');
  const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText;
  if (!hasSvgRootElement(text)) {
    throw new BadRequestError('Invalid SVG file: missing <svg> root element');
  }
  for (const forbidden of SVG_FORBIDDEN_PATTERNS) {
    if (forbidden.test(text)) {
      throw new BadRequestError('SVG file contains disallowed active content');
    }
  }
  const decodedText = decodeXmlEntities(text);
  const compactDecoded = stripAsciiControlAndWhitespace(decodedText);
  if (
    SVG_DISALLOWED_SCHEME_PATTERN.test(compactDecoded) ||
    hasDisallowedSvgHref(text) ||
    hasDisallowedSvgCssUrl(decodedText)
  ) {
    throw new BadRequestError('SVG file contains disallowed active content');
  }
  return {
    storedFormat: 'svg',
    mimeType: 'image/svg+xml',
    triangleCount: 0,
    bboxMinX: 0,
    bboxMinY: 0,
    bboxMinZ: 0,
    bboxMaxX: 0,
    bboxMaxY: 0,
    bboxMaxZ: 0,
    sizeX: 0,
    sizeY: 0,
    sizeZ: 0,
  };
}

function validateDxfBuffer(buffer: Buffer): ValidatedCadAsset {
  const text = decodeStrictUtf8(buffer, 'DXF');
  const lines = text.split(/\r?\n/);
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
    throw new BadRequestError('Invalid DXF file: missing SECTION or EOF markers');
  }
  return {
    storedFormat: 'dxf',
    mimeType: 'application/dxf',
    triangleCount: 0,
    bboxMinX: 0,
    bboxMinY: 0,
    bboxMinZ: 0,
    bboxMaxX: 0,
    bboxMaxY: 0,
    bboxMaxZ: 0,
    sizeX: 0,
    sizeY: 0,
    sizeZ: 0,
  };
}

function isAllowedOffHeader(token: string): boolean {
  for (const allowed of ALLOWED_OFF_HEADERS) {
    if (token === allowed) {
      return true;
    }
  }
  return false;
}

function parseNonNegativeInt(token: string, errorMessage: string): number {
  if (!NON_NEGATIVE_INT_PATTERN.test(token)) {
    throw new BadRequestError(errorMessage);
  }
  const value = Number(token);
  if (!Number.isSafeInteger(value)) {
    throw new BadRequestError(errorMessage);
  }
  return value;
}

function validateOffBuffer(buffer: Buffer): ValidatedCadAsset {
  const text = decodeStrictUtf8(buffer, 'OFF');
  const lines: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const commentStart = rawLine.indexOf('#');
    const withoutComment = commentStart === -1 ? rawLine : rawLine.slice(0, commentStart);
    const trimmed = withoutComment.trim();
    if (trimmed.length > 0) {
      lines.push(trimmed);
    }
  }
  if (lines.length === 0) {
    throw new BadRequestError('Invalid OFF file header');
  }

  const headerTokens = lines[0].split(/\s+/);
  if (!isAllowedOffHeader(headerTokens[0])) {
    throw new BadRequestError('Invalid OFF file header');
  }

  let countTokens: string[];
  let dataStartLine: number;
  if (headerTokens.length === 1) {
    if (lines.length < 2) {
      throw new BadRequestError('Invalid OFF file header');
    }
    countTokens = lines[1].split(/\s+/);
    dataStartLine = 2;
  } else if (headerTokens.length === 4) {
    countTokens = [headerTokens[1], headerTokens[2], headerTokens[3]];
    dataStartLine = 1;
  } else {
    throw new BadRequestError('Invalid OFF file header');
  }

  if (countTokens.length !== 3) {
    throw new BadRequestError('Invalid OFF counts header');
  }
  const vertexCount = parseNonNegativeInt(countTokens[0], 'Invalid OFF vertex count');
  const faceCount = parseNonNegativeInt(countTokens[1], 'Invalid OFF face count');
  parseNonNegativeInt(countTokens[2], 'Invalid OFF edge count');

  if (vertexCount < 3) {
    throw new BadRequestError('OFF mesh must contain at least 3 vertices');
  }
  if (vertexCount > MAX_OFF_VERTICES) {
    throw new BadRequestError(`OFF mesh exceeds maximum of ${MAX_OFF_VERTICES} vertices`);
  }
  if (faceCount < 1) {
    throw new BadRequestError('OFF mesh must contain at least 1 face');
  }
  if (faceCount > MAX_MESH_TRIANGLES) {
    throw new BadRequestError(`OFF mesh exceeds maximum of ${MAX_MESH_TRIANGLES} faces`);
  }
  if (lines.length < dataStartLine + vertexCount + faceCount) {
    throw new BadRequestError('OFF file is truncated');
  }
  if (lines.length > dataStartLine + vertexCount + faceCount) {
    throw new BadRequestError('OFF file contains unexpected trailing data');
  }

  let bboxMinX = Infinity;
  let bboxMinY = Infinity;
  let bboxMinZ = Infinity;
  let bboxMaxX = -Infinity;
  let bboxMaxY = -Infinity;
  let bboxMaxZ = -Infinity;

  let vertexIndex = 0;
  while (vertexIndex < vertexCount) {
    const parts = lines[dataStartLine + vertexIndex].split(/\s+/);
    if (parts.length < 3) {
      throw new BadRequestError('Invalid OFF vertex line');
    }
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    const z = Number(parts[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
      throw new BadRequestError('OFF mesh contains non-finite vertex coordinates');
    }
    if (x < bboxMinX) {
      bboxMinX = x;
    }
    if (y < bboxMinY) {
      bboxMinY = y;
    }
    if (z < bboxMinZ) {
      bboxMinZ = z;
    }
    if (x > bboxMaxX) {
      bboxMaxX = x;
    }
    if (y > bboxMaxY) {
      bboxMaxY = y;
    }
    if (z > bboxMaxZ) {
      bboxMaxZ = z;
    }
    vertexIndex += 1;
  }

  let triangleCount = 0;
  let faceIndex = 0;
  while (faceIndex < faceCount) {
    const parts = lines[dataStartLine + vertexCount + faceIndex].split(/\s+/);
    if (parts.length < 4) {
      throw new BadRequestError('Invalid OFF face line');
    }
    const polygonVertices = parseNonNegativeInt(parts[0], 'Invalid OFF face vertex count');
    if (polygonVertices < 3 || parts.length < 1 + polygonVertices) {
      throw new BadRequestError('Invalid OFF face line');
    }
    triangleCount += polygonVertices - 2;
    if (triangleCount > MAX_MESH_TRIANGLES) {
      throw new BadRequestError(`OFF mesh exceeds maximum of ${MAX_MESH_TRIANGLES} triangles`);
    }
    let cornerIndex = 0;
    while (cornerIndex < polygonVertices) {
      const refVertex = parseNonNegativeInt(
        parts[1 + cornerIndex],
        'Invalid OFF face vertex index',
      );
      if (refVertex >= vertexCount) {
        throw new BadRequestError('OFF face references out-of-range vertex index');
      }
      cornerIndex += 1;
    }
    faceIndex += 1;
  }

  const sizeX = bboxMaxX - bboxMinX;
  const sizeY = bboxMaxY - bboxMinY;
  const sizeZ = bboxMaxZ - bboxMinZ;
  if (!Number.isFinite(sizeX) || !Number.isFinite(sizeY) || !Number.isFinite(sizeZ)) {
    throw new BadRequestError('OFF mesh bounds exceed finite limits');
  }

  return {
    storedFormat: 'off',
    mimeType: 'text/plain',
    triangleCount,
    bboxMinX,
    bboxMinY,
    bboxMinZ,
    bboxMaxX,
    bboxMaxY,
    bboxMaxZ,
    sizeX,
    sizeY,
    sizeZ,
  };
}

function expectedStoredFormatForSource(sourceFormat: string): CadStoredFormat {
  switch (sourceFormat) {
    case 'svg':
      return 'svg';
    case 'dxf':
      return 'dxf';
    case 'off':
      return 'off';
    case 'stl':
    case 'obj':
    case 'ply':
    case '3mf':
    case 'glb':
    case 'gltf':
    case 'amf':
    case 'dae':
    case 'step':
    case 'stp':
    case 'iges':
    case 'igs':
    case 'brep':
      return 'stl';
    default:
      throw new BadRequestError(`Unsupported CAD source format: ${sourceFormat}`);
  }
}

export type CadStoredFormat = 'stl' | 'svg' | 'dxf' | 'off';

export function validateCadSourceFormat(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  for (const allowed of ALLOWED_SOURCE_FORMATS) {
    if (normalized === allowed) {
      return normalized;
    }
  }
  throw new BadRequestError(`Unsupported CAD source format: ${raw.trim()}`);
}

export function validateCadStoredFormat(raw: string): CadStoredFormat {
  const normalized = raw.trim().toLowerCase();
  switch (normalized) {
    case 'stl':
      return 'stl';
    case 'svg':
      return 'svg';
    case 'dxf':
      return 'dxf';
    case 'off':
      return 'off';
    default:
      throw new BadRequestError('storedFormat must be stl, svg, dxf, or off');
  }
}

export function validateCadFormatPair(sourceFormat: string, storedFormat: CadStoredFormat): void {
  const expected = expectedStoredFormatForSource(sourceFormat);
  if (storedFormat !== expected) {
    throw new BadRequestError(
      `Source format ${sourceFormat} must be stored as ${expected}, not ${storedFormat}`,
    );
  }
}

export function validateCadBuffer(
  buffer: Buffer,
  storedFormat: CadStoredFormat,
): ValidatedCadAsset {
  switch (storedFormat) {
    case 'stl':
      return validateStlBuffer(buffer);
    case 'svg':
      return validateSvgBuffer(buffer);
    case 'dxf':
      return validateDxfBuffer(buffer);
    case 'off':
      return validateOffBuffer(buffer);
  }
}
