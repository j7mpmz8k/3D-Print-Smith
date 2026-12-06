import { requestJson } from './httpClient';

export type VersionSource = 'lithophane' | 'ai' | 'manual' | 'restore' | 'remix' | 'image_edit' | 'blank';

export type VersionCreateSource = 'manual' | 'lithophane' | 'image_edit';

export interface VersionSummary {
  versionId: number;
  versionNumber: number;
  parentVersionId: number | null;
  source: VersionSource;
  prompt: string | null;
  hasThumbnail: boolean;
  createdAt: string;
}

export interface VersionImageLink {
  imageId: number;
  role: 'geometry' | 'reference';
}

export interface VersionDetail extends VersionSummary {
  scadCode: string;
  images: VersionImageLink[];
}

export interface VersionCreateInput {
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
};
