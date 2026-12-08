import { requestJson } from './httpClient';

interface CadAssetListResponse {
  cadAssets: CadAssetMeta[];
}

interface CadAssetResponse {
  cadAsset: CadAssetMeta;
}

interface OkResponse {
  ok: boolean;
}

export type CadStoredFormat = 'stl' | 'svg' | 'dxf' | 'off';

export interface CadAssetMeta {
  cadAssetId: number;
  projectId: number;
  filename: string;
  originalFilename: string;
  sourceFormat: string;
  storedFormat: CadStoredFormat;
  triangleCount: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  bboxMinX: number;
  bboxMinY: number;
  bboxMinZ: number;
  bboxMaxX: number;
  bboxMaxY: number;
  bboxMaxZ: number;
  byteLength: number;
  hasThumbnail: boolean;
  createdAt: string;
}

export function getCadAssetUrl(cadAssetId: number): string {
  return `/api/cad-assets/${cadAssetId}`;
}

export function getCadAssetThumbnailUrl(cadAssetId: number): string {
  return `/api/cad-assets/${cadAssetId}/thumbnail`;
}

export const cadAssetsApi = {
  async list(projectId: number): Promise<CadAssetMeta[]> {
    const response = await requestJson<CadAssetListResponse>(
      `/api/projects/${projectId}/cad-assets`,
      {},
    );
    return response.cadAssets;
  },

  async upload(
    projectId: number,
    file: Blob,
    filename: string,
    storedFormat: CadStoredFormat,
    sourceFormat: string,
  ): Promise<CadAssetMeta> {
    // requestJson only sets Content-Type for string bodies, so the browser is
    // free to add the multipart boundary header that FormData requires.
    const formData = new FormData();
    formData.append('file', file, filename.trim());
    formData.append('storedFormat', storedFormat);
    formData.append('sourceFormat', sourceFormat.trim());

    const response = await requestJson<CadAssetResponse>(
      `/api/projects/${projectId}/cad-assets`,
      {
        method: 'POST',
        body: formData,
      },
    );
    return response.cadAsset;
  },

  async uploadThumbnail(cadAssetId: number, pngBlob: Blob): Promise<void> {
    const formData = new FormData();
    formData.append('file', pngBlob, 'thumbnail.png');

    await requestJson<OkResponse>(`/api/cad-assets/${cadAssetId}/thumbnail`, {
      method: 'PUT',
      body: formData,
    });
  },

  async deleteCadAsset(cadAssetId: number): Promise<void> {
    await requestJson<OkResponse>(`/api/cad-assets/${cadAssetId}`, { method: 'DELETE' });
  },
};
