import { useCallback, useEffect, useRef, useState } from 'react';
import { cadAssetsApi } from '../api/cadAssetsApi';
import type { CadAssetMeta, CadStoredFormat } from '../api/cadAssetsApi';
import { getApiErrorMessage } from '../api/httpClient';
import { useAuth } from '../contexts/AuthContext';
import { renderStlThumbnailPng } from '../lib/cadThumbnail';

interface UseCadAssetsValue {
  cadAssets: CadAssetMeta[];
  loading: boolean;
  error: string;
  uploadCadAsset: (
    file: Blob,
    filename: string,
    storedFormat: CadStoredFormat,
    sourceFormat: string,
  ) => Promise<CadAssetMeta>;
  deleteCadAsset: (cadAssetId: number) => Promise<void>;
  refresh: () => Promise<void>;
}

/**
 * ViewModel over cadAssetsApi for one project's imported CAD assets. Resets
 * whenever the route's projectId or the signed-in viewer changes, waits for
 * the initial session probe before loading, and race-guards async updates.
 */
export function useCadAssets(projectId: number | null): UseCadAssetsValue {
  const projectIdRef = useRef<number | null>(projectId);
  projectIdRef.current = projectId;

  const auth = useAuth();
  const authLoading = auth.loading;
  const viewerUserId = auth.user === null ? null : auth.user.userId;

  const [cadAssets, setCadAssets] = useState<CadAssetMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    setCadAssets([]);
    setError('');
    setLoading(true);

    if (projectId === null) {
      setLoading(false);
      return;
    }

    if (authLoading) {
      return;
    }

    let cancelled = false;
    cadAssetsApi
      .list(projectId)
      .then((list) => {
        if (!cancelled) {
          setCadAssets(list);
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
  }, [projectId, authLoading, viewerUserId]);

  const uploadCadAsset = useCallback(
    async (
      file: Blob,
      filename: string,
      storedFormat: CadStoredFormat,
      sourceFormat: string,
    ): Promise<CadAssetMeta> => {
      if (projectId === null) {
        throw new Error('CAD assets can only be uploaded inside a project');
      }
      const targetProjectId = projectId;
      const created = await cadAssetsApi.upload(
        targetProjectId,
        file,
        filename.trim(),
        storedFormat,
        sourceFormat.trim(),
      );
      if (projectIdRef.current !== targetProjectId) {
        return created;
      }
      setCadAssets((current) => [created, ...current]);
      setError('');

      if (created.storedFormat === 'stl') {
        void (async () => {
          try {
            const pngBlob = await renderStlThumbnailPng(file);
            if (pngBlob === null) {
              return;
            }
            await cadAssetsApi.uploadThumbnail(created.cadAssetId, pngBlob);
            if (projectIdRef.current !== targetProjectId) {
              return;
            }
            setCadAssets((current) =>
              current.map((item) =>
                item.cadAssetId === created.cadAssetId ? { ...item, hasThumbnail: true } : item,
              ),
            );
          } catch {
            // Standalone thumbnail generation is best-effort; never fail CAD upload.
          }
        })();
      }

      return created;
    },
    [projectId],
  );

  const deleteCadAsset = useCallback(
    async (cadAssetId: number): Promise<void> => {
      if (projectId === null) {
        throw new Error('CAD assets can only be deleted inside a project');
      }
      const targetProjectId = projectId;
      await cadAssetsApi.deleteCadAsset(cadAssetId);
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      setCadAssets((current) => current.filter((item) => item.cadAssetId !== cadAssetId));
      setError('');
    },
    [projectId],
  );

  const refresh = useCallback(async (): Promise<void> => {
    const activeProjectId = projectIdRef.current;
    if (activeProjectId === null) {
      return;
    }
    setLoading(true);
    try {
      const list = await cadAssetsApi.list(activeProjectId);
      if (projectIdRef.current !== activeProjectId) {
        return;
      }
      setCadAssets(list);
      setError('');
    } catch (caught) {
      if (projectIdRef.current !== activeProjectId) {
        return;
      }
      setError(getApiErrorMessage(caught));
    } finally {
      if (projectIdRef.current === activeProjectId) {
        setLoading(false);
      }
    }
  }, []);

  return {
    cadAssets,
    loading,
    error,
    uploadCadAsset,
    deleteCadAsset,
    refresh,
  };
}
