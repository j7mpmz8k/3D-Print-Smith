import { BadRequestError } from '../errors';

const MAX_IMAGE_DIMENSION = 16384;
const MAX_IMAGE_PIXELS = 16_777_216;
const INVALID_IMAGE_MESSAGE = 'Invalid or unsupported image file';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const VP8_SYNC_CODE = [0x9d, 0x01, 0x2a];

interface ImageHeaderInfo {
  mimeType: ImageMimeType;
  width: number;
  height: number;
}

type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

function hasBytes(buffer: Buffer, offset: number, expected: number[]): boolean {
  if (offset + expected.length > buffer.length) {
    return false;
  }
  for (const [index, byte] of expected.entries()) {
    if (buffer[offset + index] !== byte) {
      return false;
    }
  }
  return true;
}

function toValidatedInfo(mimeType: ImageMimeType, width: number, height: number): ImageHeaderInfo {
  if (width < 1 || height < 1) {
    throw new BadRequestError('Image dimensions must be positive');
  }
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) {
    throw new BadRequestError(`Image dimensions must not exceed ${MAX_IMAGE_DIMENSION} pixels`);
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    throw new BadRequestError(`Image area must not exceed ${MAX_IMAGE_PIXELS} pixels`);
  }
  return { mimeType, width, height };
}

function readLittleEndian24(buffer: Buffer, offset: number): number {
  return buffer[offset] + (buffer[offset + 1] << 8) + (buffer[offset + 2] << 16);
}

function inspectPng(buffer: Buffer): ImageHeaderInfo {
  // A PNG must carry the 8-byte signature plus a complete IHDR chunk:
  // 4 length bytes (PNG mandates 13), the chunk type at bytes 12..16, the
  // 13-byte payload with big-endian width/height at 16/20, and a 4-byte CRC.
  if (buffer.length < 33 || buffer.readUInt32BE(8) !== 13) {
    throw new BadRequestError(INVALID_IMAGE_MESSAGE);
  }
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') {
    throw new BadRequestError(INVALID_IMAGE_MESSAGE);
  }
  return toValidatedInfo('image/png', buffer.readUInt32BE(16), buffer.readUInt32BE(20));
}

function isJpeg(buffer: Buffer): boolean {
  return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
}

// SOF0..SOF15 carry the pixel geometry, except DHT (C4), JPG (C8) and
// DAC (CC) which share the C0..CF marker range but describe tables/streams.
function isJpegStartOfFrame(marker: number): boolean {
  if (marker < 0xc0 || marker > 0xcf) {
    return false;
  }
  return marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function inspectJpeg(buffer: Buffer): ImageHeaderInfo {
  // Walk marker segments from the first byte after SOI; every marker must be
  // prefixed by at least one 0xff byte. Segments carry a big-endian length
  // (including itself) to skip past.
  let offset = 2;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0xff) {
      throw new BadRequestError(INVALID_IMAGE_MESSAGE);
    }
    while (offset < buffer.length && buffer[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buffer.length) {
      break;
    }
    const marker = buffer[offset];
    offset += 1;
    if (marker === 0x00 || marker === 0xd8) {
      // A stuffed 0xff 0x00 only occurs inside entropy data and SOI can never
      // repeat; both mean this is not a header region we can walk.
      throw new BadRequestError(INVALID_IMAGE_MESSAGE);
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      // EOI ends the stream and SOS starts entropy data: no SOF was found.
      break;
    }
    if (isJpegStartOfFrame(marker)) {
      // SOFn payload: length(2), precision(1), height(2), width(2), big-endian.
      if (offset + 7 > buffer.length) {
        throw new BadRequestError(INVALID_IMAGE_MESSAGE);
      }
      const sofLength = buffer.readUInt16BE(offset);
      if (sofLength < 7 || offset + sofLength > buffer.length) {
        throw new BadRequestError(INVALID_IMAGE_MESSAGE);
      }
      const height = buffer.readUInt16BE(offset + 3);
      const width = buffer.readUInt16BE(offset + 5);
      return toValidatedInfo('image/jpeg', width, height);
    }
    if (offset + 2 > buffer.length) {
      throw new BadRequestError(INVALID_IMAGE_MESSAGE);
    }
    const segmentLength = buffer.readUInt16BE(offset);
    if (segmentLength < 2) {
      throw new BadRequestError(INVALID_IMAGE_MESSAGE);
    }
    offset += segmentLength;
  }
  throw new BadRequestError(INVALID_IMAGE_MESSAGE);
}

function isWebp(buffer: Buffer): boolean {
  return (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  );
}

function inspectWebp(buffer: Buffer): ImageHeaderInfo {
  // Scan the RIFF chunks: an extended (VP8X) container stores the true canvas
  // size, otherwise the first VP8 (lossy) or VP8L (lossless) frame header wins.
  let vp8xWidth: number | null = null;
  let vp8xHeight: number | null = null;
  let streamWidth: number | null = null;
  let streamHeight: number | null = null;

  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const fourcc = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const dataOffset = offset + 8;

    if (dataOffset + chunkSize > buffer.length) {
      throw new BadRequestError(INVALID_IMAGE_MESSAGE);
    }

    switch (fourcc) {
      case 'VP8X': {
        // VP8X payload: flags(1), reserved(3), canvas width-1 (24-bit LE),
        // canvas height-1 (24-bit LE).
        if (chunkSize < 10) {
          throw new BadRequestError(INVALID_IMAGE_MESSAGE);
        }
        if (vp8xWidth === null) {
          vp8xWidth = 1 + readLittleEndian24(buffer, dataOffset + 4);
          vp8xHeight = 1 + readLittleEndian24(buffer, dataOffset + 7);
        }
        break;
      }
      case 'VP8 ': {
        // VP8 frame: 3-byte frame tag, 3-byte sync code, then 16-bit LE
        // width/height whose top 2 bits are scale factors.
        if (chunkSize < 10) {
          throw new BadRequestError(INVALID_IMAGE_MESSAGE);
        }
        if (streamWidth === null) {
          if (!hasBytes(buffer, dataOffset + 3, VP8_SYNC_CODE)) {
            throw new BadRequestError(INVALID_IMAGE_MESSAGE);
          }
          streamWidth = buffer.readUInt16LE(dataOffset + 6) & 0x3fff;
          streamHeight = buffer.readUInt16LE(dataOffset + 8) & 0x3fff;
        }
        break;
      }
      case 'VP8L': {
        // VP8L: signature byte 0x2F, then a 32-bit LE value packing
        // width-1 (14 bits), height-1 (14 bits), alpha and version bits.
        if (chunkSize < 5) {
          throw new BadRequestError(INVALID_IMAGE_MESSAGE);
        }
        if (streamWidth === null) {
          if (buffer[dataOffset] !== 0x2f) {
            throw new BadRequestError(INVALID_IMAGE_MESSAGE);
          }
          const bits = buffer.readUInt32LE(dataOffset + 1);
          streamWidth = (bits & 0x3fff) + 1;
          streamHeight = ((bits >> 14) & 0x3fff) + 1;
        }
        break;
      }
      default:
        break;
    }

    offset = dataOffset + chunkSize;
    if (chunkSize % 2 === 1) {
      offset += 1;
    }
  }

  if (vp8xWidth !== null && vp8xHeight !== null) {
    return toValidatedInfo('image/webp', vp8xWidth, vp8xHeight);
  }
  if (streamWidth !== null && streamHeight !== null) {
    return toValidatedInfo('image/webp', streamWidth, streamHeight);
  }
  throw new BadRequestError(INVALID_IMAGE_MESSAGE);
}

export type { ImageMimeType };

export function inspectImageBuffer(buffer: Buffer): ImageHeaderInfo {
  if (hasBytes(buffer, 0, PNG_SIGNATURE)) {
    return inspectPng(buffer);
  }
  if (isJpeg(buffer)) {
    return inspectJpeg(buffer);
  }
  if (isWebp(buffer)) {
    return inspectWebp(buffer);
  }
  throw new BadRequestError(INVALID_IMAGE_MESSAGE);
}
