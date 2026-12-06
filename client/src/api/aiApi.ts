import { requestJson } from './httpClient';
import type { VersionDetail } from './versionsApi';

interface AiGenerateResponse {
  version: VersionDetail;
}

export interface AiGenerateInput {
  prompt: string;
  referenceImageIds: number[];
  geometryImageIds: number[];
  cadAssetIds?: number[];
}

export const aiApi = {
  async generateScad(
    projectId: number,
    input: AiGenerateInput,
    signal: AbortSignal,
  ): Promise<VersionDetail> {
    const cadAssetIds = input.cadAssetIds === undefined ? [] : input.cadAssetIds;
    const response = await requestJson<AiGenerateResponse>(`/api/projects/${projectId}/ai`, {
      method: 'POST',
      signal,
      body: JSON.stringify({
        prompt: input.prompt.trim(),
        referenceImageIds: input.referenceImageIds,
        geometryImageIds: input.geometryImageIds,
        cadAssetIds,
      }),
    });
    return response.version;
  },
};
