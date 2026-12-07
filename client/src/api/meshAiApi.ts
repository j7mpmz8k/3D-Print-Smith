import type { CadAssetMeta } from './cadAssetsApi';
import { requestJson } from './httpClient';
import type { VersionDetail } from './versionsApi';

interface MeshAiSettingsResponse {
  settings: MeshAiSettingsSummary | null;
}

interface MeshAiSettingsSaveResponse {
  settings: MeshAiSettingsSummary;
}

export type MeshAiProvider = 'meshy' | 'tripo' | 'self_hosted';

export interface MeshAiSettingsSummary {
  provider: MeshAiProvider;
  baseUrl: string;
  hasKey: boolean;
  keyLast4: string | null;
  updatedAt: string;
}

export interface SaveMeshAiSettingsInput {
  provider: MeshAiProvider;
  baseUrl: string;
  apiKey: string;
}

export interface TestMeshAiResult {
  ok: boolean;
  message: string;
}

export interface GenerateMeshInput {
  prompt?: string;
  referenceImageId?: number | null;
}

export type GenerateMeshResult =
  | {
      kind: 'version';
      version: VersionDetail;
      cadAsset: CadAssetMeta;
    }
  | {
      kind: 'glb';
      filename: string;
      glbBase64: string;
      promptLabel: string;
      provider: MeshAiProvider;
    };

export async function getMeshAiSettings(): Promise<MeshAiSettingsSummary | null> {
  const response = await requestJson<MeshAiSettingsResponse>('/api/settings/mesh-ai', {});
  return response.settings;
}

export async function saveMeshAiSettings(
  input: SaveMeshAiSettingsInput,
): Promise<MeshAiSettingsSummary> {
  const response = await requestJson<MeshAiSettingsSaveResponse>('/api/settings/mesh-ai', {
    method: 'PUT',
    body: JSON.stringify({
      provider: input.provider,
      baseUrl: input.baseUrl.trim(),
      apiKey: input.apiKey.trim(),
    }),
  });
  return response.settings;
}

export async function deleteMeshAiKey(): Promise<MeshAiSettingsSummary | null> {
  const response = await requestJson<MeshAiSettingsResponse>('/api/settings/mesh-ai/key', {
    method: 'DELETE',
  });
  return response.settings;
}

export async function testMeshAiConnection(): Promise<TestMeshAiResult> {
  return requestJson<TestMeshAiResult>('/api/settings/mesh-ai/test', {
    method: 'POST',
  });
}

export async function generateOrganicMesh(
  projectId: number,
  input: GenerateMeshInput,
  signal?: AbortSignal,
): Promise<GenerateMeshResult> {
  const payload: { prompt?: string; referenceImageId?: number | null } = {};
  if (input.prompt !== undefined) {
    payload.prompt = input.prompt.trim();
  }
  if (input.referenceImageId !== undefined) {
    payload.referenceImageId = input.referenceImageId;
  }

  return requestJson<GenerateMeshResult>(`/api/projects/${projectId}/mesh-ai`, {
    method: 'POST',
    signal,
    body: JSON.stringify(payload),
  });
}
