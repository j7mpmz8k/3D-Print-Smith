import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CryptoService } from '../services/cryptoService';

// The EncryptedSecret shape is structural: cryptoService.ts keeps the interface
// private, so tests declare the same three base64 fields locally.
interface EncryptedSecret {
  ciphertext: string;
  iv: string;
  tag: string;
}

const HEX_KEY_A = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
const HEX_KEY_B = 'ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100';
const IV_BYTE_LENGTH = 12;
const TAG_BYTE_LENGTH = 16;

// Flip the first base64 character to another alphabet character. The first
// character always carries high bits of the first decoded byte, so the decoded
// bytes differ while the value stays decodable base64 of the same length.
function flipBase64Char(value: string): string {
  const flipped = value.startsWith('A') ? 'B' : 'A';
  return flipped + value.slice(1);
}

function base64ByteLength(value: string): number {
  return Buffer.from(value, 'base64').length;
}

describe('CryptoService', () => {
  it('round-trips ASCII, unicode and long plaintexts', () => {
    const service = new CryptoService(HEX_KEY_A);
    const plaintexts = [
      'sk-live-1234-abcdef',
      'héllo — ünïcode ✓ 日本語 🖨️',
      'a'.repeat(100000) + 'énd 🚀 tail',
    ];

    for (const plaintext of plaintexts) {
      const secret = service.encrypt(plaintext);
      assert.equal(typeof secret.ciphertext, 'string');
      assert.equal(typeof secret.iv, 'string');
      assert.equal(typeof secret.tag, 'string');
      assert.equal(base64ByteLength(secret.iv), IV_BYTE_LENGTH, 'the IV must be 12 bytes');
      assert.equal(base64ByteLength(secret.tag), TAG_BYTE_LENGTH, 'the tag must be 16 bytes');
      assert.equal(
        base64ByteLength(secret.ciphertext),
        Buffer.byteLength(plaintext, 'utf8'),
        'GCM ciphertext must match the UTF-8 plaintext length',
      );
      assert.equal(service.decrypt(secret), plaintext);
    }
  });

  it('encrypts the same plaintext to distinct IVs and ciphertexts on every call', () => {
    const service = new CryptoService(HEX_KEY_A);
    const first = service.encrypt('same plaintext');
    const second = service.encrypt('same plaintext');

    assert.notEqual(first.iv, second.iv, 'each encryption must draw a fresh random IV');
    assert.notEqual(
      first.ciphertext,
      second.ciphertext,
      'a fresh IV must change the ciphertext too',
    );
    assert.equal(service.decrypt(first), 'same plaintext');
    assert.equal(service.decrypt(second), 'same plaintext');
  });

  it('rejects tampered ciphertext, auth tags and IVs', () => {
    const service = new CryptoService(HEX_KEY_A);
    const secret = service.encrypt('attack at dawn');

    const tamperedCiphertext: EncryptedSecret = {
      ciphertext: flipBase64Char(secret.ciphertext),
      iv: secret.iv,
      tag: secret.tag,
    };
    assert.throws(() => service.decrypt(tamperedCiphertext), Error);

    const tamperedTag: EncryptedSecret = {
      ciphertext: secret.ciphertext,
      iv: secret.iv,
      tag: flipBase64Char(secret.tag),
    };
    assert.throws(() => service.decrypt(tamperedTag), Error);

    const tamperedIv: EncryptedSecret = {
      ciphertext: secret.ciphertext,
      iv: flipBase64Char(secret.iv),
      tag: secret.tag,
    };
    assert.throws(() => service.decrypt(tamperedIv), Error);
  });

  it('rejects malformed IV and auth tag lengths', () => {
    const service = new CryptoService(HEX_KEY_A);
    const secret = service.encrypt('format guard');

    const shortIv: EncryptedSecret = {
      ciphertext: secret.ciphertext,
      iv: Buffer.alloc(IV_BYTE_LENGTH - 1).toString('base64'),
      tag: secret.tag,
    };
    assert.throws(() => service.decrypt(shortIv), /Invalid encrypted secret format/);

    const longIv: EncryptedSecret = {
      ciphertext: secret.ciphertext,
      iv: Buffer.alloc(IV_BYTE_LENGTH + 1).toString('base64'),
      tag: secret.tag,
    };
    assert.throws(() => service.decrypt(longIv), /Invalid encrypted secret format/);

    const emptyIv: EncryptedSecret = { ciphertext: secret.ciphertext, iv: '', tag: secret.tag };
    assert.throws(() => service.decrypt(emptyIv), /Invalid encrypted secret format/);

    const shortTag: EncryptedSecret = {
      ciphertext: secret.ciphertext,
      iv: secret.iv,
      tag: Buffer.alloc(TAG_BYTE_LENGTH - 1).toString('base64'),
    };
    assert.throws(() => service.decrypt(shortTag), /Invalid encrypted secret format/);

    const longTag: EncryptedSecret = {
      ciphertext: secret.ciphertext,
      iv: secret.iv,
      tag: Buffer.alloc(TAG_BYTE_LENGTH + 1).toString('base64'),
    };
    assert.throws(() => service.decrypt(longTag), /Invalid encrypted secret format/);
  });

  it('cannot decrypt a secret produced with a different key', () => {
    const serviceA = new CryptoService(HEX_KEY_A);
    const serviceB = new CryptoService(HEX_KEY_B);
    const secret = serviceA.encrypt('locked to key A');

    assert.throws(() => serviceB.decrypt(secret), Error);
    assert.equal(serviceA.decrypt(secret), 'locked to key A');
  });

  it('rejects invalid hex keys in the constructor', () => {
    const invalidKeys = [
      '',
      '00112233',
      HEX_KEY_A.slice(0, 63),
      HEX_KEY_A + '0',
      'zz'.repeat(32),
      HEX_KEY_A.slice(0, 63) + 'g',
    ];

    for (const invalidKey of invalidKeys) {
      assert.throws(
        () => new CryptoService(invalidKey),
        /ENCRYPTION_KEY must be a 64-character hex string/,
      );
    }
  });
});
