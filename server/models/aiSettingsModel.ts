import type { Pool } from 'pg';
import { BadRequestError } from '../errors';
import { CryptoService } from '../services/cryptoService';

const MAX_BASE_URL_LENGTH = 500;
const MAX_MODEL_LENGTH = 200;
const MIN_API_KEY_LENGTH = 8;
const MAX_API_KEY_LENGTH = 512;

interface AiSettingsRow {
  base_url: string;
  model: string;
  api_key_ciphertext: string | null;
  api_key_iv: string | null;
  api_key_tag: string | null;
  api_key_last4: string | null;
  updated_at: Date;
}

const SUMMARY_COLUMNS = `
  base_url, model, api_key_ciphertext, api_key_iv, api_key_tag, api_key_last4, updated_at`;

function containsForbiddenCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function isForbiddenMetadataHost(rawHostname: string): boolean {
  let hostname = rawHostname.toLowerCase();
  while (hostname.endsWith('.')) {
    hostname = hostname.slice(0, -1);
  }
  if (
    hostname === 'metadata.google.internal' ||
    hostname.endsWith('.metadata.google.internal')
  ) {
    return true;
  }
  if (hostname.startsWith('169.254.')) {
    return true;
  }
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    const ipv6 = hostname.slice(1, -1);
    if (ipv6 === 'fd00:ec2::254') {
      return true;
    }
    if (ipv6.startsWith('::ffff:a9fe:') || ipv6.startsWith('::ffff:169.254.')) {
      return true;
    }
    const firstSegment = ipv6.split(':')[0];
    if (firstSegment.length > 0) {
      const firstGroup = Number.parseInt(firstSegment, 16);
      if (!Number.isNaN(firstGroup) && (firstGroup & 0xffc0) === 0xfe80) {
        return true;
      }
    }
  }
  return false;
}

function validateBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  if (containsForbiddenCharacter(trimmed)) {
    throw new BadRequestError('baseUrl contains invalid characters');
  }
  let normalized = trimmed;
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized.length < 1 || normalized.length > MAX_BASE_URL_LENGTH) {
    throw new BadRequestError(`baseUrl must be between 1 and ${MAX_BASE_URL_LENGTH} characters`);
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new BadRequestError('baseUrl must be a valid http:// or https:// URL');
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.hostname.length === 0
  ) {
    throw new BadRequestError('baseUrl must be a valid http:// or https:// URL');
  }
  if (
    /\s/.test(normalized) ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    throw new BadRequestError(
      'baseUrl must not contain credentials, query strings, fragments, or whitespace',
    );
  }
  if (isForbiddenMetadataHost(parsed.hostname)) {
    throw new BadRequestError('baseUrl must not target link-local or cloud metadata addresses');
  }
  return normalized;
}

function validateModel(rawModel: string): string {
  const trimmed = rawModel.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_MODEL_LENGTH) {
    throw new BadRequestError(`model must be between 1 and ${MAX_MODEL_LENGTH} characters`);
  }
  if (containsForbiddenCharacter(trimmed)) {
    throw new BadRequestError('model contains invalid characters');
  }
  return trimmed;
}

function validateApiKey(rawApiKey: string): string {
  const trimmed = rawApiKey.trim();
  if (trimmed.length === 0) {
    return trimmed;
  }
  // Short keys would leak most or all of the plaintext through keyLast4, and
  // oversized keys crash fetch() Headers ByteString conversion upstream.
  if (trimmed.length < MIN_API_KEY_LENGTH || trimmed.length > MAX_API_KEY_LENGTH) {
    throw new BadRequestError(
      `apiKey must be between ${MIN_API_KEY_LENGTH} and ${MAX_API_KEY_LENGTH} characters`,
    );
  }
  for (const char of trimmed) {
    const code = char.charCodeAt(0);
    if (code < 0x21 || code > 0x7e) {
      throw new BadRequestError('apiKey contains invalid characters');
    }
  }
  return trimmed;
}

function toSummary(row: AiSettingsRow): AiSettingsSummary {
  return {
    baseUrl: row.base_url,
    model: row.model,
    hasKey: row.api_key_ciphertext !== null,
    keyLast4: row.api_key_last4,
    updatedAt: row.updated_at.toISOString(),
  };
}

interface AiSettingsSummary {
  baseUrl: string;
  model: string;
  hasKey: boolean;
  keyLast4: string | null;
  updatedAt: string;
}

interface DecryptedAiSettings {
  baseUrl: string;
  model: string;
  apiKey: string | null;
}

export interface UpsertAiSettingsInput {
  baseUrl: string;
  model: string;
  apiKey: string;
}

export class AiSettingsModel {
  private pool: Pool;
  private cryptoService: CryptoService;

  constructor(pool: Pool, cryptoService: CryptoService) {
    this.pool = pool;
    this.cryptoService = cryptoService;
  }

  async getSummary(userId: number): Promise<AiSettingsSummary | null> {
    const result = await this.pool.query<AiSettingsRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM user_ai_settings WHERE user_id = $1`,
      [userId],
    );
    if (result.rows.length === 0) {
      return null;
    }
    return toSummary(result.rows[0]);
  }

  async getDecrypted(userId: number): Promise<DecryptedAiSettings | null> {
    const result = await this.pool.query<AiSettingsRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM user_ai_settings WHERE user_id = $1`,
      [userId],
    );
    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0];
    if (
      (row.api_key_ciphertext !== null) !==
      (row.api_key_iv !== null && row.api_key_tag !== null)
    ) {
      throw new Error('Corrupted AI key record');
    }
    let apiKey: string | null = null;
    if (
      row.api_key_ciphertext !== null &&
      row.api_key_iv !== null &&
      row.api_key_tag !== null
    ) {
      apiKey = this.cryptoService.decrypt({
        ciphertext: row.api_key_ciphertext,
        iv: row.api_key_iv,
        tag: row.api_key_tag,
      });
    }

    return {
      baseUrl: row.base_url,
      model: row.model,
      apiKey,
    };
  }

  async upsert(userId: number, input: UpsertAiSettingsInput): Promise<AiSettingsSummary> {
    const baseUrl = validateBaseUrl(input.baseUrl);
    const model = validateModel(input.model);
    const trimmedKey = validateApiKey(input.apiKey);

    if (trimmedKey.length === 0) {
      const existingResult = await this.pool.query<{
        base_url: string;
        api_key_ciphertext: string | null;
      }>(
        'SELECT base_url, api_key_ciphertext FROM user_ai_settings WHERE user_id = $1',
        [userId],
      );
      if (existingResult.rows.length > 0) {
        const existing = existingResult.rows[0];
        if (
          existing.api_key_ciphertext !== null &&
          new URL(baseUrl).origin !== new URL(existing.base_url).origin
        ) {
          throw new BadRequestError(
            'Please re-enter your API key when changing the provider URL',
          );
        }
      }

      const result = await this.pool.query<AiSettingsRow>(
        `INSERT INTO user_ai_settings (user_id, base_url, model)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO UPDATE SET
           base_url = EXCLUDED.base_url,
           model = EXCLUDED.model,
           updated_at = now()
         RETURNING ${SUMMARY_COLUMNS}`,
        [userId, baseUrl, model],
      );
      return toSummary(result.rows[0]);
    }

    const encrypted = this.cryptoService.encrypt(trimmedKey);
    const keyLast4 = trimmedKey.slice(-4);
    const result = await this.pool.query<AiSettingsRow>(
      `INSERT INTO user_ai_settings
         (user_id, base_url, model, api_key_ciphertext, api_key_iv, api_key_tag, api_key_last4)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (user_id) DO UPDATE SET
         base_url = EXCLUDED.base_url,
         model = EXCLUDED.model,
         api_key_ciphertext = EXCLUDED.api_key_ciphertext,
         api_key_iv = EXCLUDED.api_key_iv,
         api_key_tag = EXCLUDED.api_key_tag,
         api_key_last4 = EXCLUDED.api_key_last4,
         updated_at = now()
       RETURNING ${SUMMARY_COLUMNS}`,
      [userId, baseUrl, model, encrypted.ciphertext, encrypted.iv, encrypted.tag, keyLast4],
    );
    return toSummary(result.rows[0]);
  }

  async deleteKey(userId: number): Promise<AiSettingsSummary | null> {
    const result = await this.pool.query<AiSettingsRow>(
      `UPDATE user_ai_settings
       SET api_key_ciphertext = NULL,
           api_key_iv = NULL,
           api_key_tag = NULL,
           api_key_last4 = NULL,
           updated_at = now()
       WHERE user_id = $1
       RETURNING ${SUMMARY_COLUMNS}`,
      [userId],
    );
    if (result.rows.length === 0) {
      return null;
    }
    return toSummary(result.rows[0]);
  }
}
