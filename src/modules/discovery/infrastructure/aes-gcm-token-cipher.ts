import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { AppError } from '../../../shared/index.js';
import type { TokenCipher } from '../application/ports/token-cipher.js';

const ALGORITHM = 'aes-256-gcm';
const ENVELOPE_VERSION = 'v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

function unreadableCredential(): AppError {
  return new AppError('Stored discovery credential cannot be decrypted', {
    statusCode: 500,
    code: 'CREDENTIAL_UNREADABLE',
  });
}

/**
 * AES-256-GCM encryption for provider tokens.
 *
 * The key is injected by the composition root as a base64-encoded 32-byte
 * secret. When it is absent the cipher still constructs, but every operation
 * fails closed with 503 so a misconfigured deployment cannot silently persist
 * plaintext credentials.
 */
export class AesGcmTokenCipher implements TokenCipher {
  private constructor(private readonly key: Buffer | null) {}

  static fromBase64Key(encoded: string | undefined): AesGcmTokenCipher {
    if (encoded === undefined || encoded.trim().length === 0) {
      return new AesGcmTokenCipher(null);
    }

    const key = Buffer.from(encoded.trim(), 'base64');
    if (key.length !== KEY_BYTES) {
      throw new AppError('FACEBOOK_TOKEN_ENCRYPTION_KEY must be a base64-encoded 32-byte key', {
        statusCode: 500,
        code: 'DISCOVERY_KEY_INVALID',
      });
    }

    return new AesGcmTokenCipher(key);
  }

  get configured(): boolean {
    return this.key !== null;
  }

  encrypt(plaintext: string): string {
    const key = this.requireKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv(ALGORITHM, key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();

    return [
      ENVELOPE_VERSION,
      iv.toString('base64url'),
      tag.toString('base64url'),
      ciphertext.toString('base64url'),
    ].join(':');
  }

  decrypt(payload: string): string {
    const key = this.requireKey();
    const parts = payload.split(':');
    if (parts.length !== 4 || parts[0] !== ENVELOPE_VERSION) {
      throw unreadableCredential();
    }

    const [, ivPart, tagPart, dataPart] = parts;
    if (ivPart === undefined || tagPart === undefined || dataPart === undefined) {
      throw unreadableCredential();
    }

    const iv = Buffer.from(ivPart, 'base64url');
    const tag = Buffer.from(tagPart, 'base64url');
    const data = Buffer.from(dataPart, 'base64url');
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || data.length === 0) {
      throw unreadableCredential();
    }

    try {
      const decipher = createDecipheriv(ALGORITHM, key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    } catch {
      // GCM authentication failure means the envelope was tampered with or the
      // key rotated; never fall back to returning partial plaintext.
      throw unreadableCredential();
    }
  }

  private requireKey(): Buffer {
    if (this.key === null) {
      throw new AppError('Discovery credential vault is not configured', {
        statusCode: 503,
        code: 'DISCOVERY_VAULT_NOT_CONFIGURED',
      });
    }
    return this.key;
  }
}
