import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, getApiErrorMessage } from '../api/httpClient';
import { projectsApi } from '../api/projectsApi';
import type { ProjectDetail, ProjectPatch } from '../api/projectsApi';
import { versionsApi } from '../api/versionsApi';
import type { VersionDetail, VersionSummary } from '../api/versionsApi';

interface UseProjectValue {
  project: ProjectDetail | null;
  versions: VersionSummary[];
  selectedVersionId: number | null;
  selectedVersion: VersionDetail | null;
  previewVersion: VersionDetail | null;
  loading: boolean;
  error: string;
  notFound: boolean;
  selectVersion: (versionId: number) => void;
  saveManualVersion: (scadCode: string) => Promise<void>;
  restoreVersion: (versionId: number) => Promise<void>;
  updateProject: (patch: ProjectPatch) => Promise<void>;
}

export function useProject(projectId: number): UseProjectValue {
  // Latest route projectId; async callbacks compare against it so responses that
  // arrive after the user navigated to another project are discarded.
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [versions, setVersions] = useState<VersionSummary[]>([]);
  const [selectedVersionId, setSelectedVersionId] = useState<number | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<VersionDetail | null>(null);
  // previewVersion keeps the most recently loaded version detail across version
  // switches so the 3D preview (WebGL canvas + worker) never remounts or blanks.
  const [previewVersion, setPreviewVersion] = useState<VersionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notFound, setNotFound] = useState(false);
  const loadedVersionIdRef = useRef<number | null>(null);

  // Reset every piece of state and reload whenever the route's projectId changes.
  useEffect(() => {
    setProject(null);
    setVersions([]);
    setSelectedVersionId(null);
    setSelectedVersion(null);
    setPreviewVersion(null);
    loadedVersionIdRef.current = null;
    setError('');
    setNotFound(false);
    setLoading(true);

    if (projectId <= 0 || !Number.isInteger(projectId)) {
      setNotFound(true);
      setLoading(false);
      return;
    }

    let cancelled = false;

    async function load(): Promise<void> {
      try {
        const [loadedProject, loadedVersions] = await Promise.all([
          projectsApi.getProject(projectId),
          versionsApi.listVersions(projectId),
        ]);
        if (cancelled) {
          return;
        }
        setProject(loadedProject);
        setVersions(loadedVersions);
        setSelectedVersionId(loadedProject.latestVersion.versionId);
        setLoading(false);
      } catch (caught) {
        if (cancelled) {
          return;
        }
        if (caught instanceof ApiError && caught.status === 404) {
          setNotFound(true);
        } else {
          setError(getApiErrorMessage(caught));
        }
        setLoading(false);
      }
    }

    load();
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // Load the code of whichever version is selected; clears the stale one first.
  // Skipped when that version's detail is already in hand (fresh save/restore),
  // and on failure the error banner shows instead of an eternal loading state.
  useEffect(() => {
    if (selectedVersionId === null) {
      return;
    }
    if (loadedVersionIdRef.current === selectedVersionId) {
      return;
    }
    setSelectedVersion(null);
    let cancelled = false;
    versionsApi
      .getVersion(projectId, selectedVersionId)
      .then((detail) => {
        if (!cancelled) {
          loadedVersionIdRef.current = selectedVersionId;
          setSelectedVersion(detail);
          setPreviewVersion(detail);
        }
      })
      .catch((caught) => {
        if (!cancelled) {
          setError(getApiErrorMessage(caught));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, selectedVersionId]);

  const selectVersion = useCallback((versionId: number): void => {
    setSelectedVersionId(versionId);
  }, []);

  const saveManualVersion = useCallback(
    async (scadCode: string): Promise<void> => {
      const created = await versionsApi.createVersion(projectId, {
        scadCode,
        source: 'manual',
        prompt: null,
      });
      if (projectIdRef.current !== projectId) {
        return;
      }
      setVersions((current) => [created, ...current]);
      setProject((current) => {
        if (current === null) {
          return current;
        }
        return { ...current, latestVersion: created };
      });
      loadedVersionIdRef.current = created.versionId;
      setSelectedVersion(created);
      setPreviewVersion(created);
      setSelectedVersionId(created.versionId);
    },
    [projectId],
  );

  const restoreVersion = useCallback(
    async (versionId: number): Promise<void> => {
      const created = await versionsApi.restoreVersion(projectId, versionId);
      if (projectIdRef.current !== projectId) {
        return;
      }
      setVersions((current) => [created, ...current]);
      setProject((current) => {
        if (current === null) {
          return current;
        }
        return { ...current, latestVersion: created };
      });
      loadedVersionIdRef.current = created.versionId;
      setSelectedVersion(created);
      setPreviewVersion(created);
      setSelectedVersionId(created.versionId);
    },
    [projectId],
  );

  const updateProject = useCallback(
    async (patch: ProjectPatch): Promise<void> => {
      const updated = await projectsApi.updateProject(projectId, patch);
      if (projectIdRef.current !== projectId) {
        return;
      }
      setProject(updated);
    },
    [projectId],
  );

  return {
    project,
    versions,
    selectedVersionId,
    selectedVersion,
    previewVersion,
    loading,
    error,
    notFound,
    selectVersion,
    saveManualVersion,
    restoreVersion,
    updateProject,
  };
}
