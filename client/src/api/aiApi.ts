import { requestJson } from './httpClient';
import type { VersionDetail } from './versionsApi';

interface AiGenerateResponse {
  version: VersionDetail;
}

export type LaserColor = 'red' | 'green' | 'blue' | 'yellow';

export interface AiLaserHighlight {
  color: LaserColor;
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  centerX: number;
  centerY: number;
  centerZ: number;
  pointCount: number;
}

export interface AiGenerateInput {
  prompt: string;
  referenceImageIds: number[];
  geometryImageIds: number[];
  cadAssetIds: number[];
  viewportSnapshot: string | null;
  laserHighlights: AiLaserHighlight[];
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
        cadAssetIds: input.cadAssetIds,
        viewportSnapshot: input.viewportSnapshot,
        laserHighlights: input.laserHighlights,
      }),
    });
    return response.version;
  },
};
