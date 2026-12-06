import { requestJson } from './httpClient';

interface ExploreResponse {
  projects: ExploreProjectSummary[];
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
}

function buildExplorePath(search: string, page: number): string {
  const params = new URLSearchParams();
  const trimmedSearch = search.trim();
  if (trimmedSearch.length > 0) {
    params.set('search', trimmedSearch);
  }
  params.set('page', String(page));
  return `/api/explore?${params.toString()}`;
}

export interface ExploreProjectSummary {
  projectId: number;
  title: string;
  description: string;
  ownerUsername: string;
  latestVersionId: number;
  latestVersionNumber: number;
  hasThumbnail: boolean;
  remixCount: number;
  publishedAt: string | null;
  updatedAt: string;
}

export interface ExplorePageResult {
  projects: ExploreProjectSummary[];
  page: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
}

export const exploreApi = {
  async list(search: string, page: number): Promise<ExplorePageResult> {
    const response = await requestJson<ExploreResponse>(buildExplorePath(search, page), {});
    return {
      projects: response.projects,
      page: response.page,
      pageSize: response.pageSize,
      totalCount: response.totalCount,
      totalPages: response.totalPages,
    };
  },
};
