import { requestJson } from './httpClient';
import type { VersionDetail } from './versionsApi';

export interface AiGenerateInput {
  prompt: string;
  referenceImageIds: number[];
  geometryImageIds: number[];
}

interface AiGenerateResponse {
  version: VersionDetail;
}

export const aiApi = {
  async generateScad(
    projectId: number,
    input: AiGenerateInput,
    signal: AbortSignal,
  ): Promise<VersionDetail> {
    const response = await requestJson<AiGenerateResponse>(`/api/projects/${projectId}/ai`, {
      method: 'POST',
      signal,
      body: JSON.stringify({
        prompt: input.prompt.trim(),
        referenceImageIds: input.referenceImageIds,
        geometryImageIds: input.geometryImageIds,
      }),
    });
    return response.version;
  },
};
