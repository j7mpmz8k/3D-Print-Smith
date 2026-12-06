import { requestJson } from './httpClient';
import type { VersionDetail } from './versionsApi';

export type ProjectVisibility = 'private' | 'public';

export interface ProjectSummary {
  projectId: number;
  title: string;
  visibility: ProjectVisibility;
  latestVersionNumber: number;
  latestVersionId: number;
  hasThumbnail: boolean;
  updatedAt: string;
}

export interface ProjectPatch {
  title?: string;
  description?: string;
  visibility?: ProjectVisibility;
}

export interface ProjectDetail {
  projectId: number;
  title: string;
  description: string;
  visibility: ProjectVisibility;
  ownerUserId: number;
  ownerUsername: string;
  isOwner: boolean;
  remixedFromVersionId: number | null;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
  latestVersion: VersionDetail;
}

interface ProjectListResponse {
  projects: ProjectSummary[];
}

interface ProjectResponse {
  project: ProjectDetail;
}

interface DeleteProjectResponse {
  ok: boolean;
}

export const projectsApi = {
  async listProjects(): Promise<ProjectSummary[]> {
    const response = await requestJson<ProjectListResponse>('/api/projects', {});
    return response.projects;
  },

  async createProject(title: string): Promise<ProjectDetail> {
    const response = await requestJson<ProjectResponse>('/api/projects', {
      method: 'POST',
      body: JSON.stringify({ title: title.trim() }),
    });
    return response.project;
  },

  async getProject(projectId: number): Promise<ProjectDetail> {
    const response = await requestJson<ProjectResponse>(`/api/projects/${projectId}`, {});
    return response.project;
  },

  async updateProject(projectId: number, patch: ProjectPatch): Promise<ProjectDetail> {
    const response = await requestJson<ProjectResponse>(`/api/projects/${projectId}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return response.project;
  },

  async deleteProject(projectId: number): Promise<void> {
    await requestJson<DeleteProjectResponse>(`/api/projects/${projectId}`, { method: 'DELETE' });
  },
};
