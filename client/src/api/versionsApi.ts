import type { CadStoredFormat } from './cadAssetsApi';
import { requestJson } from './httpClient';

type VersionSource =
  | 'lithophane'
  | 'ai'
  | 'manual'
  | 'restore'
  | 'remix'
  | 'image_edit'
  | 'cad_import'
  | 'blank';

type VersionCreateSource = 'manual' | 'lithophane' | 'image_edit' | 'cad_import';

interface VersionImageLink {
  imageId: number;
  role: 'geometry' | 'reference';
}

interface VersionCreateInput {
  scadCode: string;
  source: VersionCreateSource;
  prompt: string | null;
}

interface VersionListResponse {
  versions: VersionSummary[];
}

interface VersionResponse {
  version: VersionDetail;
}

interface ThumbnailUploadResponse {
  ok: boolean;
  versionId: number;
  hasThumbnail: boolean;
}

export interface VersionCadAssetLink {
  cadAssetId: number;
  filename: string;
  storedFormat: CadStoredFormat;
}

export interface VersionSummary {
  versionId: number;
  versionNumber: number;
  parentVersionId: number | null;
  source: VersionSource;
  prompt: string | null;
  hasThumbnail: boolean;
  createdAt: string;
}

export interface VersionDetail extends VersionSummary {
  scadCode: string;
  images: VersionImageLink[];
  cadAssets: VersionCadAssetLink[];
}

export function getVersionThumbnailUrl(versionId: number): string {
  return `/api/versions/${versionId}/thumbnail`;
}

export const versionsApi = {
  async listVersions(projectId: number): Promise<VersionSummary[]> {
    const response = await requestJson<VersionListResponse>(`/api/projects/${projectId}/versions`, {});
    return response.versions;
  },

  async getVersion(projectId: number, versionId: number): Promise<VersionDetail> {
    const response = await requestJson<VersionResponse>(`/api/projects/${projectId}/versions/${versionId}`, {});
    return response.version;
  },

  async createVersion(projectId: number, input: VersionCreateInput): Promise<VersionDetail> {
    const response = await requestJson<VersionResponse>(`/api/projects/${projectId}/versions`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return response.version;
  },

  async restoreVersion(projectId: number, versionId: number): Promise<VersionDetail> {
    const response = await requestJson<VersionResponse>(
      `/api/projects/${projectId}/versions/${versionId}/restore`,
      { method: 'POST' },
    );
    return response.version;
  },

  async uploadThumbnail(projectId: number, versionId: number, pngBlob: Blob): Promise<void> {
    // requestJson only sets Content-Type for string bodies, so the browser is
    // free to add the multipart boundary header that FormData requires.
    const formData = new FormData();
    formData.append('thumbnail', pngBlob, 'thumbnail.png');

    await requestJson<ThumbnailUploadResponse>(
      `/api/projects/${projectId}/versions/${versionId}/thumbnail`,
      { method: 'PUT', body: formData },
    );
  },
};
