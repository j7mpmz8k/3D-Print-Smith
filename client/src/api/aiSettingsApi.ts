import { requestJson } from './httpClient';

interface SettingsResponse {
  settings: AiSettingsSummary | null;
}

interface SaveResponse {
  settings: AiSettingsSummary;
}

interface TestResponse {
  result: AiTestResult;
}

interface ModelsResponse {
  models: AiModelOption[];
}

interface UsageResponse {
  usage: AiUsageSummary;
}

export interface AiSettingsSummary {
  baseUrl: string;
  model: string;
  hasKey: boolean;
  keyLast4: string | null;
  updatedAt: string;
}

export interface AiSettingsSaveInput {
  baseUrl: string;
  model: string;
  apiKey: string;
}

export interface AiTestResult {
  ok: true;
  model: string;
  latencyMs: number;
}

export interface AiModelOption {
  id: string;
  label: string;
  supportsVision: boolean | null;
}

export type AiUsageKind = 'llm' | 'mesh';

export interface AiUsageEntry {
  aiRequestId: number;
  model: string;
  status: 'success' | 'error';
  promptTokens: number | null;
  completionTokens: number | null;
  durationMs: number;
  createdAt: string;
}

export interface AiUsageSummary {
  totalRequests: number;
  successCount: number;
  errorCount: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  averageLatencyMs: number | null;
  recent: AiUsageEntry[];
}

export const aiSettingsApi = {
  async get(): Promise<AiSettingsSummary | null> {
    const response = await requestJson<SettingsResponse>('/api/settings/ai', {});
    return response.settings;
  },

  async save(input: AiSettingsSaveInput): Promise<AiSettingsSummary> {
    const response = await requestJson<SaveResponse>('/api/settings/ai', {
      method: 'PUT',
      body: JSON.stringify({
        baseUrl: input.baseUrl.trim(),
        model: input.model.trim(),
        apiKey: input.apiKey.trim(),
      }),
    });
    return response.settings;
  },

  async deleteKey(): Promise<AiSettingsSummary | null> {
    const response = await requestJson<SettingsResponse>('/api/settings/ai/key', {
      method: 'DELETE',
    });
    return response.settings;
  },

  async testConnection(): Promise<AiTestResult> {
    const response = await requestJson<TestResponse>('/api/settings/ai/test', {
      method: 'POST',
    });
    return response.result;
  },

  async listModels(): Promise<AiModelOption[]> {
    const response = await requestJson<ModelsResponse>('/api/settings/ai/models', {});
    return response.models;
  },

  async getUsage(kind: AiUsageKind, signal: AbortSignal): Promise<AiUsageSummary> {
    const response = await requestJson<UsageResponse>(
      `/api/settings/ai/usage?kind=${encodeURIComponent(kind)}`,
      { signal },
    );
    return response.usage;
  },
};
