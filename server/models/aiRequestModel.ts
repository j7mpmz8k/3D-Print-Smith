import type { Pool } from 'pg';

const MAX_RAW_RESPONSE_LENGTH = 100000;
const MAX_ERROR_MESSAGE_LENGTH = 4000;
const MAX_PG_INT = 2147483647;
const RECENT_USAGE_LIMIT = 10;

function sanitizeText(value: string, maxLength: number): string {
  const withoutNul = value.split('\u0000').join('');
  if (withoutNul.length <= maxLength) {
    return withoutNul;
  }
  return withoutNul.slice(0, maxLength);
}

function sanitizeTokenCount(value: number | null): number | null {
  if (value === null || !Number.isInteger(value) || value < 0 || value > MAX_PG_INT) {
    return null;
  }
  return value;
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
  promptTokens: number | null;
  completionTokens: number | null;
}

interface LogMeshAiRequestInput {
  userId: number;
  projectId: number;
  versionId: number | null;
  model: string;
  status: AiRequestStatus;
  errorMessage: string | null;
  durationMs: number;
}

interface AiUsageEntry {
  aiRequestId: number;
  model: string;
  status: AiRequestStatus;
  promptTokens: number | null;
  completionTokens: number | null;
  durationMs: number;
  createdAt: string;
}

interface AiUsageSummary {
  totalRequests: number;
  successCount: number;
  errorCount: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  averageLatencyMs: number | null;
  recent: AiUsageEntry[];
}

interface UsageAggregateRow {
  total_requests: string;
  success_count: string;
  error_count: string;
  total_prompt_tokens: string;
  total_completion_tokens: string;
  average_latency_ms: string | null;
}

interface UsageRecentRow {
  ai_request_id: number;
  model: string;
  status: AiRequestStatus;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  duration_ms: number | null;
  created_at: Date;
}

export type AiRequestKind = 'llm' | 'mesh';

export class AiRequestModel {
  private pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  private async insertRequest(
    requestKind: AiRequestKind,
    entry: LogAiRequestInput,
  ): Promise<void> {
    const rawResponse =
      entry.rawResponse === null ? null : sanitizeText(entry.rawResponse, MAX_RAW_RESPONSE_LENGTH);
    const errorMessage =
      entry.errorMessage === null
        ? null
        : sanitizeText(entry.errorMessage, MAX_ERROR_MESSAGE_LENGTH);
    const prompt = sanitizeText(entry.prompt, MAX_ERROR_MESSAGE_LENGTH);
    const model = sanitizeText(entry.model, 200);
    const durationMs = Math.max(0, Math.round(entry.durationMs));
    const promptTokens = sanitizeTokenCount(entry.promptTokens);
    const completionTokens = sanitizeTokenCount(entry.completionTokens);

    await this.pool.query(
      `INSERT INTO ai_requests
         (user_id, project_id, version_id, request_kind, prompt, model, status, raw_response, error_message, duration_ms, prompt_tokens, completion_tokens)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        entry.userId,
        entry.projectId,
        entry.versionId,
        requestKind,
        prompt,
        model,
        entry.status,
        rawResponse,
        errorMessage,
        durationMs,
        promptTokens,
        completionTokens,
      ],
    );
  }

  async log(entry: LogAiRequestInput): Promise<void> {
    await this.insertRequest('llm', entry);
  }

  async logMesh(entry: LogMeshAiRequestInput): Promise<void> {
    await this.insertRequest('mesh', {
      userId: entry.userId,
      projectId: entry.projectId,
      versionId: entry.versionId,
      prompt: '',
      model: entry.model,
      status: entry.status,
      rawResponse: null,
      errorMessage: entry.errorMessage,
      durationMs: entry.durationMs,
      promptTokens: null,
      completionTokens: null,
    });
  }

  async getUsageSummary(userId: number, requestKind: AiRequestKind): Promise<AiUsageSummary> {
    const aggregateResult = await this.pool.query<UsageAggregateRow>(
      `SELECT
         COUNT(*) AS total_requests,
         COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS success_count,
         COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) AS error_count,
         COALESCE(SUM(prompt_tokens), 0) AS total_prompt_tokens,
         COALESCE(SUM(completion_tokens), 0) AS total_completion_tokens,
         AVG(duration_ms) AS average_latency_ms
       FROM ai_requests
       WHERE user_id = $1 AND request_kind = $2`,
      [userId, requestKind],
    );

    const recentResult = await this.pool.query<UsageRecentRow>(
      `SELECT ai_request_id, model, status, prompt_tokens, completion_tokens, duration_ms, created_at
       FROM ai_requests
       WHERE user_id = $1 AND request_kind = $2
       ORDER BY created_at DESC, ai_request_id DESC
       LIMIT $3`,
      [userId, requestKind, RECENT_USAGE_LIMIT],
    );

    const aggregateRow = aggregateResult.rows[0];
    const averageLatencyMs =
      aggregateRow.average_latency_ms === null
        ? null
        : Math.round(Number(aggregateRow.average_latency_ms));
    const recent: AiUsageEntry[] = [];
    for (const row of recentResult.rows) {
      recent.push({
        aiRequestId: Number(row.ai_request_id),
        model: row.model,
        status: row.status,
        promptTokens: row.prompt_tokens === null ? null : Number(row.prompt_tokens),
        completionTokens: row.completion_tokens === null ? null : Number(row.completion_tokens),
        durationMs: row.duration_ms === null ? 0 : Number(row.duration_ms),
        createdAt: row.created_at.toISOString(),
      });
    }

    return {
      totalRequests: Number(aggregateRow.total_requests),
      successCount: Number(aggregateRow.success_count),
      errorCount: Number(aggregateRow.error_count),
      totalPromptTokens: Number(aggregateRow.total_prompt_tokens),
      totalCompletionTokens: Number(aggregateRow.total_completion_tokens),
      averageLatencyMs,
      recent,
    };
  }
}
