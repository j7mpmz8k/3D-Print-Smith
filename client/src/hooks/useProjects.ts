import { useCallback, useEffect, useState } from 'react';
import { projectsApi } from '../api/projectsApi';
import type { ProjectDetail, ProjectSummary } from '../api/projectsApi';
import { getApiErrorMessage } from '../api/httpClient';

interface UseProjectsValue {
  projects: ProjectSummary[];
  loading: boolean;
  error: string;
  createProject: (title: string) => Promise<ProjectDetail>;
  createProjectFromTemplate: (title: string, scadCode: string | null) => Promise<ProjectDetail>;
  deleteProject: (projectId: number) => Promise<void>;
}

function toSummary(detail: ProjectDetail): ProjectSummary {
  return {
    projectId: detail.projectId,
    title: detail.title,
    visibility: detail.visibility,
    latestVersionNumber: detail.latestVersion.versionNumber,
    latestVersionId: detail.latestVersion.versionId,
    hasThumbnail: detail.latestVersion.hasThumbnail,
    updatedAt: detail.updatedAt,
  };
}

export function useProjects(): UseProjectsValue {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    projectsApi
      .listProjects()
      .then((list) => {
        if (!cancelled) {
          setProjects(list);
        }
      })
      .catch((caught) => {
        if (!cancelled) {
          setError(getApiErrorMessage(caught));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const createProject = useCallback(async (title: string): Promise<ProjectDetail> => {
    const created = await projectsApi.createProject(title);
    setProjects((current) => [toSummary(created), ...current]);
    return created;
  }, []);

  const createProjectFromTemplate = useCallback(
    async (title: string, scadCode: string | null): Promise<ProjectDetail> => {
      const created = await projectsApi.createProjectFromTemplate(title, scadCode);
      setProjects((current) => [toSummary(created), ...current]);
      return created;
    },
    [],
  );

  const deleteProject = useCallback(async (projectId: number): Promise<void> => {
    await projectsApi.deleteProject(projectId);
    setProjects((current) => current.filter((project) => project.projectId !== projectId));
  }, []);

  return {
    projects,
    loading,
    error,
    createProject,
    createProjectFromTemplate,
    deleteProject,
  };
}
