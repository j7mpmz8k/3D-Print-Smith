import crypto from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const IV_BYTE_LENGTH = 12;
const TAG_BYTE_LENGTH = 16;

interface EncryptedSecret {
  ciphertext: string;
  iv: string;
  tag: string;
}

export class CryptoService {
  private key: Buffer;

  constructor(hexKey: string) {
    if (!HEX_KEY_PATTERN.test(hexKey)) {
      throw new Error('ENCRYPTION_KEY must be a 64-character hex string');
    }
    this.key = Buffer.from(hexKey, 'hex');
  }

  encrypt(plaintext: string): EncryptedSecret {
    const iv = crypto.randomBytes(IV_BYTE_LENGTH);
    const cipher = crypto.createCipheriv(ALGORITHM, this.key, iv, {
      authTagLength: TAG_BYTE_LENGTH,
    });
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      ciphertext: encrypted.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
    };
  }

  decrypt(secret: EncryptedSecret): string {
    const iv = Buffer.from(secret.iv, 'base64');
    const tag = Buffer.from(secret.tag, 'base64');
    const ciphertext = Buffer.from(secret.ciphertext, 'base64');
    // Node's base64 decoder silently strips non-alphabet characters, so the
    // round-trip re-encode is the only way to detect injected garbage: a
    // canonical string must decode and re-encode to itself byte-for-byte.
    if (
      iv.toString('base64') !== secret.iv ||
      tag.toString('base64') !== secret.tag ||
      ciphertext.toString('base64') !== secret.ciphertext ||
      iv.length !== IV_BYTE_LENGTH ||
      tag.length !== TAG_BYTE_LENGTH
    ) {
      throw new Error('Invalid encrypted secret format');
    }

    const decipher = crypto.createDecipheriv(ALGORITHM, this.key, iv, {
      authTagLength: TAG_BYTE_LENGTH,
    });
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  }
}
