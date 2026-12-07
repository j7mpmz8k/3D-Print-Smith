import type { Pool } from 'pg';
import { BadRequestError } from '../errors';
import { CryptoService } from '../services/cryptoService';
import { validateApiKey, validateBaseUrl } from './aiSettingsValidation';

export type MeshAiProvider = 'meshy' | 'tripo' | 'self_hosted';

interface MeshAiSettingsRow {
  provider: MeshAiProvider;
  base_url: string;
  encrypted_api_key: string | null;
  api_key_last4: string | null;
  updated_at: Date;
}

interface EncryptedSecretPayload {
  ciphertext: string;
  iv: string;
  tag: string;
}

const SUMMARY_COLUMNS = `
  provider, base_url, encrypted_api_key, api_key_last4, updated_at`;

function validateProvider(rawProvider: string): MeshAiProvider {
  const trimmed = rawProvider.trim();
  switch (trimmed) {
    case 'meshy':
    case 'tripo':
    case 'self_hosted':
      return trimmed;
    default:
      throw new BadRequestError("provider must be 'meshy', 'tripo', or 'self_hosted'");
  }
}

function parseEncryptedSecretPayload(raw: string): EncryptedSecretPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('Corrupted mesh AI key record');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Corrupted mesh AI key record');
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.ciphertext !== 'string' ||
    typeof record.iv !== 'string' ||
    typeof record.tag !== 'string'
  ) {
    throw new Error('Corrupted mesh AI key record');
  }
  return {
    ciphertext: record.ciphertext,
    iv: record.iv,
    tag: record.tag,
  };
}

function toSummary(row: MeshAiSettingsRow): MeshAiSettingsSummary {
  return {
    provider: row.provider,
    baseUrl: row.base_url,
    hasKey: row.encrypted_api_key !== null,
    keyLast4: row.api_key_last4,
    updatedAt: row.updated_at.toISOString(),
  };
}

interface MeshAiSettingsSummary {
  provider: MeshAiProvider;
  baseUrl: string;
  hasKey: boolean;
  keyLast4: string | null;
  updatedAt: string;
}

interface DecryptedMeshAiSettings {
  provider: MeshAiProvider;
  baseUrl: string;
  apiKey: string | null;
}

export interface UpsertMeshAiSettingsInput {
  provider: string;
  baseUrl: string;
  apiKey: string;
}

export class MeshAiSettingsModel {
  private pool: Pool;
  private cryptoService: CryptoService;

  constructor(pool: Pool, cryptoService: CryptoService) {
    this.pool = pool;
    this.cryptoService = cryptoService;
  }

  async getSummary(userId: number): Promise<MeshAiSettingsSummary | null> {
    const result = await this.pool.query<MeshAiSettingsRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM user_mesh_ai_settings WHERE user_id = $1`,
      [userId],
    );
    if (result.rows.length === 0) {
      return null;
    }
    return toSummary(result.rows[0]);
  }

  async getDecrypted(userId: number): Promise<DecryptedMeshAiSettings | null> {
    const result = await this.pool.query<MeshAiSettingsRow>(
      `SELECT ${SUMMARY_COLUMNS} FROM user_mesh_ai_settings WHERE user_id = $1`,
      [userId],
    );
    if (result.rows.length === 0) {
      return null;
    }

    const row = result.rows[0];
    let apiKey: string | null = null;
    if (row.encrypted_api_key !== null) {
      const secretPayload = parseEncryptedSecretPayload(row.encrypted_api_key);
      apiKey = this.cryptoService.decrypt(secretPayload);
    }

    return {
      provider: row.provider,
      baseUrl: row.base_url,
      apiKey,
    };
  }

  async upsert(userId: number, input: UpsertMeshAiSettingsInput): Promise<MeshAiSettingsSummary> {
    const provider = validateProvider(input.provider);
    const baseUrl = validateBaseUrl(input.baseUrl);
    const trimmedKey = validateApiKey(input.apiKey);

    if (trimmedKey.length === 0) {
      const existingResult = await this.pool.query<{
        provider: MeshAiProvider;
        base_url: string;
        encrypted_api_key: string | null;
      }>(
        'SELECT provider, base_url, encrypted_api_key FROM user_mesh_ai_settings WHERE user_id = $1',
        [userId],
      );
      if (existingResult.rows.length > 0) {
        const existing = existingResult.rows[0];
        if (
          existing.encrypted_api_key !== null &&
          (provider !== existing.provider ||
            new URL(baseUrl).origin !== new URL(existing.base_url).origin)
        ) {
          throw new BadRequestError(
            'Please enter a new API key (or remove your saved key first) when changing the provider or URL',
          );
        }
      }

      const result = await this.pool.query<MeshAiSettingsRow>(
        `INSERT INTO user_mesh_ai_settings (user_id, provider, base_url)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO UPDATE SET
           provider = EXCLUDED.provider,
           base_url = EXCLUDED.base_url,
           updated_at = now()
         RETURNING ${SUMMARY_COLUMNS}`,
        [userId, provider, baseUrl],
      );
      return toSummary(result.rows[0]);
    }

    const encrypted = this.cryptoService.encrypt(trimmedKey);
    const encodedKey = JSON.stringify({
      ciphertext: encrypted.ciphertext,
      iv: encrypted.iv,
      tag: encrypted.tag,
    });
    const keyLast4 = trimmedKey.slice(-4);
    const result = await this.pool.query<MeshAiSettingsRow>(
      `INSERT INTO user_mesh_ai_settings
         (user_id, provider, base_url, encrypted_api_key, api_key_last4)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO UPDATE SET
         provider = EXCLUDED.provider,
         base_url = EXCLUDED.base_url,
         encrypted_api_key = EXCLUDED.encrypted_api_key,
         api_key_last4 = EXCLUDED.api_key_last4,
         updated_at = now()
       RETURNING ${SUMMARY_COLUMNS}`,
      [userId, provider, baseUrl, encodedKey, keyLast4],
    );
    return toSummary(result.rows[0]);
  }

  async deleteKey(userId: number): Promise<MeshAiSettingsSummary | null> {
    const result = await this.pool.query<MeshAiSettingsRow>(
      `UPDATE user_mesh_ai_settings
       SET encrypted_api_key = NULL,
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
