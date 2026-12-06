import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import OpenSCAD from '@lofcz/openscad-wasm';
import { generateLithophaneScad } from '../../client/src/lib/lithophaneGenerator';
import { BadRequestError } from '../errors';
import { inspectImageBuffer } from '../services/imageHeader';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const VP8_SYNC_CODE = [0x9d, 0x01, 0x2a];
const MAX_DIMENSION = 16384;

function buildCrcTable(): Int32Array {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let value = n;
    for (let bit = 0; bit < 8; bit++) {
      if ((value & 1) !== 0) {
        value = 0xedb88320 ^ (value >>> 1);
      } else {
        value = value >>> 1;
      }
    }
    table[n] = value;
  }
  return table;
}

const CRC_TABLE = buildCrcTable();

function crc32(bytes: Buffer): number {
  let crc = -1;
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 0xff];
  }
  return (crc ^ -1) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([length, crcInput, crc]);
}

// A header-only PNG: inspectImageBuffer reads the signature and IHDR chunk, so
// no pixel payload is needed to exercise its public contract.
function buildPngWithDimensions(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IEND', Buffer.alloc(0))]);
}

// A real grayscale PNG (8-bit, filter byte 0 per scanline) usable by OpenSCAD.
function buildGrayscalePng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc(height * (1 + width));
  const denominator = 2 * (width - 1) + (height - 1);
  for (const y of Array.from({ length: height }, (_, index) => index)) {
    const rowStart = y * (1 + width);
    raw[rowStart] = 0;
    for (const [x] of Array.from({ length: width }, (_, index) => index).entries()) {
      raw[rowStart + 1 + x] = Math.round((255 * (2 * x + y)) / denominator);
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function jpegSegment(marker: number, payload: Buffer): Buffer {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(payload.length + 2, 0);
  return Buffer.concat([Buffer.from([0xff, marker]), length, payload]);
}

function jpegSofPayload(width: number, height: number): Buffer {
  return Buffer.from([8, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 1]);
}

function buildJpeg(segments: Buffer[]): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, ...segments, eoi]);
}

function buildBaselineJpegApp0(): Buffer {
  const jfif = Buffer.from([
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  return jpegSegment(0xe0, jfif);
}

function riffChunk(fourcc: string, payload: Buffer): Buffer {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(payload.length, 0);
  return Buffer.concat([Buffer.from(fourcc, 'ascii'), size, payload]);
}

function buildWebp(chunks: Buffer[]): Buffer {
  const body = Buffer.concat(chunks);
  const riffSize = Buffer.alloc(4);
  riffSize.writeUInt32LE(body.length + 4, 0);
  return Buffer.concat([
    Buffer.from('RIFF', 'ascii'),
    riffSize,
    Buffer.from('WEBP', 'ascii'),
    body,
  ]);
}

function buildLossyWebp(width: number, height: number, syncCode: number[]): Buffer {
  const payload = Buffer.alloc(10);
  payload[3] = syncCode[0];
  payload[4] = syncCode[1];
  payload[5] = syncCode[2];
  payload.writeUInt16LE(width, 6);
  payload.writeUInt16LE(height, 8);
  return buildWebp([riffChunk('VP8 ', payload)]);
}

function buildLosslessWebp(width: number, height: number): Buffer {
  const payload = Buffer.alloc(5);
  payload[0] = 0x2f;
  const bits = width - 1 + (height - 1) * 0x4000;
  payload.writeUInt32LE(bits, 1);
  return buildWebp([riffChunk('VP8L', payload)]);
}

function writeLittleEndian24(value: number): Buffer {
  const bytes = Buffer.alloc(3);
  bytes.writeUIntLE(value, 0, 3);
  return bytes;
}

function buildExtendedWebp(width: number, height: number): Buffer {
  const payload = Buffer.alloc(10);
  payload[0] = 0;
  writeLittleEndian24(width - 1).copy(payload, 4);
  writeLittleEndian24(height - 1).copy(payload, 7);
  return buildWebp([riffChunk('VP8X', payload)]);
}

function assertScadError(call: () => void, nameFragment: string): void {
  assert.throws(call, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, new RegExp(nameFragment));
    return true;
  });
}

describe('generateLithophaneScad', () => {
  it('emits the verified spike formula for invert=true with no border', () => {
    const scad = generateLithophaneScad(7, 101, 51, {
      widthMm: 100,
      minThicknessMm: 0.8,
      maxThicknessMm: 3,
      invert: true,
      borderWidthMm: 0,
    });

    assert.deepEqual(scad.split('\n'), [
      '// PrintSmith lithophane (image 7)',
      'width = 100;',
      'depth = 50;',
      'min_t = 0.8;',
      'max_t = 3;',
      'img_w = 101;',
      'img_h = 51;',
      '',
      'union() {',
      '  translate([0, 0, min_t]) scale([width / (img_w - 1), depth / (img_h - 1), (max_t - min_t) / 100]) translate([0, 0, 100 - 100 / 255]) surface(file = "img_7.png", invert = true);',
      '  cube([width, depth, min_t]);',
      '}',
      '',
    ]);
  });

  it('emits invert=false without the invert z-shift', () => {
    const scad = generateLithophaneScad(2147483647, 80, 40, {
      widthMm: 60,
      minThicknessMm: 0.5,
      maxThicknessMm: 2.5,
      invert: false,
      borderWidthMm: 0,
    });

    assert.match(
      scad,
      /scale\(\[width \/ \(img_w - 1\), depth \/ \(img_h - 1\), \(max_t - min_t\) \/ 100\]\) surface\(file = "img_2147483647\.png", invert = false\);/,
    );
    assert.equal(scad.includes('100 - 100 / 255'), false);
    assert.match(scad, /cube\(\[width, depth, min_t\]\);/);
  });

  it('wraps the relief in a border translate and adds a solid outer frame when borderWidthMm > 0', () => {
    const scad = generateLithophaneScad(12, 5, 4, {
      widthMm: 40,
      minThicknessMm: 1,
      maxThicknessMm: 4,
      invert: true,
      borderWidthMm: 2.5,
    });

    assert.deepEqual(scad.split('\n'), [
      '// PrintSmith lithophane (image 12)',
      'width = 40;',
      'depth = 30;',
      'min_t = 1;',
      'max_t = 4;',
      'border = 2.5;',
      'img_w = 5;',
      'img_h = 4;',
      '',
      'union() {',
      '  translate([border, border, 0]) {',
      '    translate([0, 0, min_t]) scale([width / (img_w - 1), depth / (img_h - 1), (max_t - min_t) / 100]) translate([0, 0, 100 - 100 / 255]) surface(file = "img_12.png", invert = true);',
      '    cube([width, depth, min_t]);',
      '  }',
      '  difference() {',
      '    cube([width + 2 * border, depth + 2 * border, max_t]);',
      '    translate([border, border, -0.1]) cube([width, depth, max_t + 0.2]);',
      '  }',
      '}',
      '',
    ]);
  });

  it('computes depth for square pixels from the pixel aspect ratio', () => {
    const scad = generateLithophaneScad(3, 200, 100, {
      widthMm: 90,
      minThicknessMm: 0.8,
      maxThicknessMm: 3,
      invert: false,
      borderWidthMm: 0,
    });

    assert.match(scad, /^depth = 44\.7739;$/m);
  });

  it('rejects invalid image ids', () => {
    assertScadError(() => generateLithophaneScad(0, 80, 40, {
      widthMm: 60,
      minThicknessMm: 0.5,
      maxThicknessMm: 2.5,
      invert: true,
      borderWidthMm: 0,
    }), 'imageId');
    assertScadError(() => generateLithophaneScad(-3, 80, 40, {
      widthMm: 60,
      minThicknessMm: 0.5,
      maxThicknessMm: 2.5,
      invert: true,
      borderWidthMm: 0,
    }), 'imageId');
    assertScadError(() => generateLithophaneScad(2.5, 80, 40, {
      widthMm: 60,
      minThicknessMm: 0.5,
      maxThicknessMm: 2.5,
      invert: true,
      borderWidthMm: 0,
    }), 'imageId');
    assertScadError(() => generateLithophaneScad(2147483648, 80, 40, {
      widthMm: 60,
      minThicknessMm: 0.5,
      maxThicknessMm: 2.5,
      invert: true,
      borderWidthMm: 0,
    }), '32-bit');
  });

  it('rejects invalid pixel dimensions', () => {
    assertScadError(() => generateLithophaneScad(1, 1, 40, {
      widthMm: 60,
      minThicknessMm: 0.5,
      maxThicknessMm: 2.5,
      invert: true,
      borderWidthMm: 0,
    }), 'pixelWidth');
    assertScadError(() => generateLithophaneScad(1, 80, 1, {
      widthMm: 60,
      minThicknessMm: 0.5,
      maxThicknessMm: 2.5,
      invert: true,
      borderWidthMm: 0,
    }), 'pixelHeight');
    assertScadError(() => generateLithophaneScad(1, 80.5, 40, {
      widthMm: 60,
      minThicknessMm: 0.5,
      maxThicknessMm: 2.5,
      invert: true,
      borderWidthMm: 0,
    }), 'pixelWidth');
    assertScadError(() => generateLithophaneScad(1, 80, 40.5, {
      widthMm: 60,
      minThicknessMm: 0.5,
      maxThicknessMm: 2.5,
      invert: true,
      borderWidthMm: 0,
    }), 'pixelHeight');
  });

  it('rejects invalid millimetre parameters', () => {
    for (const widthMm of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      assertScadError(() => generateLithophaneScad(1, 80, 40, {
        widthMm,
        minThicknessMm: 0.5,
        maxThicknessMm: 2.5,
        invert: true,
        borderWidthMm: 0,
      }), 'widthMm');
    }
    for (const minThicknessMm of [0, -1]) {
      assertScadError(() => generateLithophaneScad(1, 80, 40, {
        widthMm: 60,
        minThicknessMm,
        maxThicknessMm: 2.5,
        invert: true,
        borderWidthMm: 0,
      }), 'minThicknessMm');
    }
    assertScadError(() => generateLithophaneScad(1, 80, 40, {
      widthMm: 60,
      minThicknessMm: 2.5,
      maxThicknessMm: 2.5,
      invert: true,
      borderWidthMm: 0,
    }), 'maxThicknessMm');
    assertScadError(() => generateLithophaneScad(1, 80, 40, {
      widthMm: 60,
      minThicknessMm: 2.5,
      maxThicknessMm: 0.5,
      invert: true,
      borderWidthMm: 0,
    }), 'maxThicknessMm');
    assertScadError(() => generateLithophaneScad(1, 80, 40, {
      widthMm: 60,
      minThicknessMm: 0.5,
      maxThicknessMm: Number.NaN,
      invert: true,
      borderWidthMm: 0,
    }), 'maxThicknessMm');
    for (const borderWidthMm of [-1, Number.NaN]) {
      assertScadError(() => generateLithophaneScad(1, 80, 40, {
        widthMm: 60,
        minThicknessMm: 0.5,
        maxThicknessMm: 2.5,
        invert: true,
        borderWidthMm,
      }), 'borderWidthMm');
    }
  });
});

describe('inspectImageBuffer', () => {
  it('reads dimensions from a valid PNG IHDR chunk', () => {
    assert.deepEqual(inspectImageBuffer(buildPngWithDimensions(300, 200)), {
      mimeType: 'image/png',
      width: 300,
      height: 200,
    });
    assert.deepEqual(inspectImageBuffer(buildPngWithDimensions(1, 1)), {
      mimeType: 'image/png',
      width: 1,
      height: 1,
    });
    assert.deepEqual(inspectImageBuffer(buildPngWithDimensions(MAX_DIMENSION, 1)), {
      mimeType: 'image/png',
      width: MAX_DIMENSION,
      height: 1,
    });
  });

  it('reads dimensions from baseline and progressive JPEG SOF markers', () => {
    const baseline = buildJpeg([buildBaselineJpegApp0(), jpegSegment(0xc0, jpegSofPayload(640, 480))]);
    assert.deepEqual(inspectImageBuffer(baseline), {
      mimeType: 'image/jpeg',
      width: 640,
      height: 480,
    });

    const progressive = buildJpeg([
      buildBaselineJpegApp0(),
      jpegSegment(0xdb, Buffer.from([0x00, 0x01, 0x02])),
      jpegSegment(0xc2, jpegSofPayload(1024, 768)),
    ]);
    assert.deepEqual(inspectImageBuffer(progressive), {
      mimeType: 'image/jpeg',
      width: 1024,
      height: 768,
    });
  });

  it('reads dimensions from lossy, lossless and extended WebP headers', () => {
    assert.deepEqual(inspectImageBuffer(buildLossyWebp(200, 150, VP8_SYNC_CODE)), {
      mimeType: 'image/webp',
      width: 200,
      height: 150,
    });
    assert.deepEqual(inspectImageBuffer(buildLosslessWebp(220, 180)), {
      mimeType: 'image/webp',
      width: 220,
      height: 180,
    });
    assert.deepEqual(inspectImageBuffer(buildExtendedWebp(320, 240)), {
      mimeType: 'image/webp',
      width: 320,
      height: 240,
    });
  });

  it('rejects buffers that are not PNG, JPEG or WebP images', () => {
    const gif = Buffer.concat([
      Buffer.from('GIF89a', 'ascii'),
      Buffer.from([0x40, 0x00, 0x30, 0x00]),
    ]);
    const wave = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from('WAVEfmt ', 'ascii'),
    ]);
    const notImages = [
      Buffer.alloc(0),
      Buffer.from('plain text, definitely not an image', 'utf8'),
      gif,
      wave,
    ];

    for (const buffer of notImages) {
      assert.throws(() => inspectImageBuffer(buffer), BadRequestError);
    }
  });

  it('rejects truncated PNG, JPEG and WebP buffers', () => {
    const truncatedPngs = [
      PNG_SIGNATURE,
      Buffer.concat([PNG_SIGNATURE, Buffer.from([0x00, 0x00, 0x00, 0x0d]), Buffer.from('IHDR', 'ascii')]),
    ];
    for (const buffer of truncatedPngs) {
      assert.throws(() => inspectImageBuffer(buffer), BadRequestError);
    }

    const truncatedJpegs = [
      Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
      Buffer.concat([Buffer.from([0xff, 0xd8]), jpegSegment(0xc0, Buffer.alloc(3))]),
      buildJpeg([jpegSegment(0xda, Buffer.from([0x12, 0x34]))]),
    ];
    for (const buffer of truncatedJpegs) {
      assert.throws(() => inspectImageBuffer(buffer), BadRequestError);
    }

    const headerOnly = buildWebp([]);
    assert.throws(() => inspectImageBuffer(headerOnly), BadRequestError);

    const cutPayload = Buffer.from([0x30, 0x01, 0x00, ...VP8_SYNC_CODE, 0xc8]);
    const truncatedChunk = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0xff, 0x00, 0x00, 0x00]),
      Buffer.from('WEBP', 'ascii'),
      Buffer.from('VP8 ', 'ascii'),
      Buffer.from([0x0a, 0x00, 0x00, 0x00]),
      cutPayload,
    ]);
    assert.throws(() => inspectImageBuffer(truncatedChunk), BadRequestError);

    const badSync = buildLossyWebp(200, 150, [0x00, 0x00, 0x00]);
    assert.throws(() => inspectImageBuffer(badSync), BadRequestError);
  });

  it('rejects zero and oversized image dimensions', () => {
    assert.throws(() => inspectImageBuffer(buildPngWithDimensions(0, 0)), BadRequestError);
    assert.throws(() => inspectImageBuffer(buildPngWithDimensions(MAX_DIMENSION + 1, 1)), BadRequestError);

    assert.throws(() => inspectImageBuffer(buildJpeg([jpegSegment(0xc0, jpegSofPayload(0, 100))])), BadRequestError);
    assert.throws(
      () => inspectImageBuffer(buildJpeg([jpegSegment(0xc0, jpegSofPayload(MAX_DIMENSION + 1, 100))])),
      BadRequestError,
    );

    assert.throws(() => inspectImageBuffer(buildLossyWebp(0, 0, VP8_SYNC_CODE)), BadRequestError);
    assert.throws(() => inspectImageBuffer(buildExtendedWebp(MAX_DIMENSION + 1, 240)), BadRequestError);
  });
});

describe('generateLithophaneScad OpenSCAD WASM integration', () => {
  // Node cannot fetch the package's file:// WASM URL, so boot it through the
  // instantiateWasm hook the package documents for Node/Deno in openscad.js.
  const wasmPath = fileURLToPath(
    new URL('../../node_modules/@lofcz/openscad-wasm/openscad.wasm', import.meta.url),
  );

  function isEmptyBinaryStl(bytes: Uint8Array): boolean {
    if (bytes.byteLength <= 84) {
      return true;
    }
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(80, true) === 0;
  }

  it('compiles the generated invert=true SCAD into a non-empty binary STL', async () => {
    const pixelsWide = 12;
    const pixelsTall = 8;
    const scad = generateLithophaneScad(9, pixelsWide, pixelsTall, {
      widthMm: 40,
      minThicknessMm: 0.8,
      maxThicknessMm: 3,
      invert: true,
      borderWidthMm: 0,
    });

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const instance = await OpenSCAD({
      noInitialRun: true,
      print: (text: string) => {
        stdoutLines.push(text);
      },
      printErr: (text: string) => {
        stderrLines.push(text);
      },
      instantiateWasm: (imports: unknown, receiveInstance: (instance: unknown) => void) => {
        return WebAssembly.instantiate(readFileSync(wasmPath), imports as WebAssembly.Imports).then(
          (result) => {
            receiveInstance(result.instance);
            return result.instance.exports;
          },
        );
      },
    });

    instance.FS.writeFile('/img_9.png', buildGrayscalePng(pixelsWide, pixelsTall));
    instance.FS.writeFile('/input.scad', scad);

    const exitCode = instance.callMain([
      '/input.scad',
      '--backend=manifold',
      '--export-format=binstl',
      '-o',
      '/output.stl',
    ]);

    assert.equal(exitCode, 0);
    const stl = instance.FS.readFile('/output.stl', { encoding: 'binary' });
    assert.equal(isEmptyBinaryStl(stl), false);
    const triangles = new DataView(stl.buffer, stl.byteOffset, stl.byteLength).getUint32(80, true);
    assert.equal(triangles > 0, true);
  });
});
