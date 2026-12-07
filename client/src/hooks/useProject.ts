import { useCallback, useEffect, useRef, useState } from 'react';
import { aiApi } from '../api/aiApi';
import type { AiGenerateInput, AiLaserHighlight } from '../api/aiApi';
import { ApiError, getApiErrorMessage } from '../api/httpClient';
import { projectsApi } from '../api/projectsApi';
import type { ProjectDetail, ProjectPatch } from '../api/projectsApi';
import { versionsApi } from '../api/versionsApi';
import type { VersionDetail, VersionSummary } from '../api/versionsApi';
import { useAuth } from '../contexts/AuthContext';

interface UseProjectValue {
  project: ProjectDetail | null;
  versions: VersionSummary[];
  selectedVersionId: number | null;
  selectedVersion: VersionDetail | null;
  previewVersion: VersionDetail | null;
  loading: boolean;
  aiGenerating: boolean;
  error: string;
  notFound: boolean;
  setOrganicGenerating: (busy: boolean) => void;
  selectVersion: (versionId: number) => void;
  applyCreatedVersion: (created: VersionDetail) => void;
  saveVersion: (scadCode: string, source: VersionSaveSource, prompt: string | null) => Promise<void>;
  saveManualVersion: (scadCode: string) => Promise<void>;
  restoreVersion: (versionId: number) => Promise<void>;
  generateAiVersion: (
    prompt: string,
    referenceImageIds: number[],
    geometryImageIds: number[],
    cadAssetIds: number[],
    viewportSnapshot: string | null,
    laserHighlights: AiLaserHighlight[],
    signal: AbortSignal,
  ) => Promise<void>;
  updateProject: (patch: ProjectPatch) => Promise<void>;
  uploadThumbnail: (versionId: number, pngBlob: Blob) => Promise<void>;
}

export type VersionSaveSource = 'manual' | 'lithophane' | 'image_edit' | 'cad_import';

export function useProject(projectId: number): UseProjectValue {
  // Latest route projectId; async callbacks compare against it so responses that
  // arrive after the user navigated to another project are discarded.
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  // /projects/:projectId sits outside <RequireAuth> for public viewing, so this
  // hook subscribes to auth state itself: logging out must immediately drop a
  // private project and disable owner edit controls, and logging in must
  // re-fetch viewability/ownership with the real viewer identity.
  const auth = useAuth();
  const authLoading = auth.loading;
  const viewerUserId = auth.user === null ? null : auth.user.userId;

  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [versions, setVersions] = useState<VersionSummary[]>([]);
  const [selectedVersionId, setSelectedVersionId] = useState<number | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<VersionDetail | null>(null);
  // previewVersion keeps the most recently loaded version detail across version
  // switches so the 3D preview (WebGL canvas + worker) never remounts or blanks.
  const [previewVersion, setPreviewVersion] = useState<VersionDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [scadGenerating, setScadGenerating] = useState(false);
  const [organicGenerating, setOrganicGeneratingState] = useState(false);
  const [error, setError] = useState('');
  const [notFound, setNotFound] = useState(false);
  // Bumped on every version selection so re-clicking the currently selected
  // (failed) version re-runs the load effect and retries it.
  const [versionLoadAttempt, setVersionLoadAttempt] = useState(0);
  const loadedVersionIdRef = useRef<number | null>(null);
  const latestVersionRef = useRef<VersionDetail | null>(null);
  latestVersionRef.current = project === null ? null : project.latestVersion;

  // Reset every piece of state and reload whenever the route's projectId or the
  // signed-in viewer changes (login/logout included).
  useEffect(() => {
    setProject(null);
    setVersions([]);
    setSelectedVersionId(null);
    setSelectedVersion(null);
    setPreviewVersion(null);
    loadedVersionIdRef.current = null;
    latestVersionRef.current = null;
    setError('');
    setNotFound(false);
    setVersionLoadAttempt(0);
    setScadGenerating(false);
    setOrganicGeneratingState(false);
    setLoading(true);

    // Wait for the initial session probe so viewability is judged with the
    // final viewer identity instead of a transient unauthenticated state.
    if (authLoading) {
      return;
    }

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
        // getProject already carries the full latestVersion detail, so seed
        // every version-related state from it and skip the redundant third
        // getVersion request on initial page load.
        loadedVersionIdRef.current = loadedProject.latestVersion.versionId;
        latestVersionRef.current = loadedProject.latestVersion;
        setProject(loadedProject);
        setVersions(loadedVersions);
        setSelectedVersionId(loadedProject.latestVersion.versionId);
        setSelectedVersion(loadedProject.latestVersion);
        setPreviewVersion(loadedProject.latestVersion);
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
  }, [projectId, authLoading, viewerUserId]);

  // Load the code of whichever version is selected while keeping the previous
  // CodePanel mounted until the fetched version resolves. Skipped when that
  // version's detail is already in hand (initial load, fresh save/restore).
  useEffect(() => {
    if (selectedVersionId === null) {
      return;
    }
    if (loadedVersionIdRef.current === selectedVersionId) {
      return;
    }
    const latest = latestVersionRef.current;
    if (latest !== null && selectedVersionId === latest.versionId) {
      loadedVersionIdRef.current = latest.versionId;
      setSelectedVersion(latest);
      setPreviewVersion(latest);
      setError('');
      return;
    }
    setError('');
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
  }, [projectId, selectedVersionId, versionLoadAttempt]);

  const setOrganicGenerating = useCallback((busy: boolean): void => {
    setOrganicGeneratingState(busy);
  }, []);

  const selectVersion = useCallback((versionId: number): void => {
    const latest = latestVersionRef.current;
    if (latest !== null && versionId === latest.versionId) {
      loadedVersionIdRef.current = latest.versionId;
      setSelectedVersion(latest);
      setPreviewVersion(latest);
      setError('');
    }
    setSelectedVersionId(versionId);
    setVersionLoadAttempt((current) => current + 1);
  }, []);

  const applyCreatedVersion = useCallback((created: VersionDetail): void => {
    // Keep the timeline sorted by versionNumber descending and never list the
    // same versionId twice: a slow response for an older save can arrive after
    // a newer one already created a higher-numbered version.
    setVersions((current) => {
      const next: VersionSummary[] = [];
      let inserted = false;
      for (const version of current) {
        if (version.versionId === created.versionId) {
          continue;
        }
        if (!inserted && version.versionNumber < created.versionNumber) {
          next.push(created);
          inserted = true;
        }
        next.push(version);
      }
      if (!inserted) {
        next.push(created);
      }
      return next;
    });
    // latestVersion only moves forward: an out-of-order response for an older
    // version must not demote the project's real latest version.
    setProject((current) => {
      if (current === null) {
        return current;
      }
      if (created.versionNumber < current.latestVersion.versionNumber) {
        return current;
      }
      return { ...current, latestVersion: created };
    });
    loadedVersionIdRef.current = created.versionId;
    setSelectedVersion(created);
    setPreviewVersion(created);
    setSelectedVersionId(created.versionId);
    setError('');
  }, []);

  const saveVersion = useCallback(
    async (scadCode: string, source: VersionSaveSource, prompt: string | null): Promise<void> => {
      const created = await versionsApi.createVersion(projectId, {
        scadCode,
        source,
        prompt,
      });
      if (projectIdRef.current !== projectId) {
        return;
      }
      applyCreatedVersion(created);
    },
    [projectId, applyCreatedVersion],
  );

  const saveManualVersion = useCallback(
    async (scadCode: string): Promise<void> => {
      await saveVersion(scadCode, 'manual', null);
    },
    [saveVersion],
  );

  const restoreVersion = useCallback(
    async (versionId: number): Promise<void> => {
      const created = await versionsApi.restoreVersion(projectId, versionId);
      if (projectIdRef.current !== projectId) {
        return;
      }
      applyCreatedVersion(created);
    },
    [projectId, applyCreatedVersion],
  );

  const generateAiVersion = useCallback(
    async (
      prompt: string,
      referenceImageIds: number[],
      geometryImageIds: number[],
      cadAssetIds: number[],
      viewportSnapshot: string | null,
      laserHighlights: AiLaserHighlight[],
      signal: AbortSignal,
    ): Promise<void> => {
      const targetProjectId = projectId;
      const input: AiGenerateInput = {
        prompt,
        referenceImageIds,
        geometryImageIds,
        cadAssetIds,
        viewportSnapshot,
        laserHighlights,
      };
      setScadGenerating(true);
      try {
        const created = await aiApi.generateScad(projectId, input, signal);
        if (projectIdRef.current !== targetProjectId) {
          return;
        }
        applyCreatedVersion(created);
      } finally {
        if (targetProjectId === projectIdRef.current) {
          setScadGenerating(false);
        }
      }
    },
    [projectId, applyCreatedVersion],
  );

  const updateProject = useCallback(
    async (patch: ProjectPatch): Promise<void> => {
      const updated = await projectsApi.updateProject(projectId, patch);
      if (projectIdRef.current !== projectId) {
        return;
      }
      setProject(updated);
      setError('');
    },
    [projectId],
  );

  // Thumbnails are best-effort: capture uploads never surface errors, and a
  // response for a project the user already left updates nothing.
  const uploadThumbnail = useCallback(
    async (versionId: number, pngBlob: Blob): Promise<void> => {
      const targetProjectId = projectId;
      try {
        await versionsApi.uploadThumbnail(targetProjectId, versionId, pngBlob);
      } catch {
        return;
      }
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      setVersions((current) => {
        const next: VersionSummary[] = [];
        for (const version of current) {
          if (version.versionId === versionId) {
            next.push({ ...version, hasThumbnail: true });
          } else {
            next.push(version);
          }
        }
        return next;
      });
      setProject((current) => {
        if (current === null || current.latestVersion.versionId !== versionId) {
          return current;
        }
        return { ...current, latestVersion: { ...current.latestVersion, hasThumbnail: true } };
      });
      // Also flip the loaded version details so ProjectPage sees
      // hasThumbnail === true immediately and stops asking for captures of
      // this version without waiting for any refetch.
      setSelectedVersion((current) => {
        if (current === null || current.versionId !== versionId) {
          return current;
        }
        return { ...current, hasThumbnail: true };
      });
      setPreviewVersion((current) => {
        if (current === null || current.versionId !== versionId) {
          return current;
        }
        return { ...current, hasThumbnail: true };
      });
    },
    [projectId],
  );

  const aiGenerating = scadGenerating || organicGenerating;

  return {
    project,
    versions,
    selectedVersionId,
    selectedVersion,
    previewVersion,
    loading,
    aiGenerating,
    error,
    notFound,
    setOrganicGenerating,
    selectVersion,
    applyCreatedVersion,
    saveVersion,
    saveManualVersion,
    restoreVersion,
    generateAiVersion,
    updateProject,
    uploadThumbnail,
  };
}
