import type { Pool } from 'pg';

const MAX_RAW_RESPONSE_LENGTH = 100000;
const MAX_ERROR_MESSAGE_LENGTH = 4000;

function sanitizeText(value: string, maxLength: number): string {
  const withoutNul = value.split('\u0000').join('');
  if (withoutNul.length <= maxLength) {
    return withoutNul;
  }
  return withoutNul.slice(0, maxLength);
}

type AiRequestStatus = 'success' | 'error';

interface LogAiRequestInput {
  userId: number;
  projectId: number;
  versionId: number | null;
  prompt: string;
  model: string;
  status: AiRequestStatus;
  rawResponse: string | null;
  errorMessage: string | null;
  durationMs: number;
}

export class AiRequestModel {
  private pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async log(entry: LogAiRequestInput): Promise<void> {
    const rawResponse =
      entry.rawResponse === null ? null : sanitizeText(entry.rawResponse, MAX_RAW_RESPONSE_LENGTH);
    const errorMessage =
      entry.errorMessage === null
        ? null
        : sanitizeText(entry.errorMessage, MAX_ERROR_MESSAGE_LENGTH);
    const prompt = sanitizeText(entry.prompt, MAX_ERROR_MESSAGE_LENGTH);
    const model = sanitizeText(entry.model, 200);
    const durationMs = Math.max(0, Math.round(entry.durationMs));

    await this.pool.query(
      `INSERT INTO ai_requests
         (user_id, project_id, version_id, prompt, model, status, raw_response, error_message, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        entry.userId,
        entry.projectId,
        entry.versionId,
        prompt,
        model,
        entry.status,
        rawResponse,
        errorMessage,
        durationMs,
      ],
    );
  }
}
