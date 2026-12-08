import { useCallback, useEffect, useRef, useState } from 'react';
import { imagesApi } from '../api/imagesApi';
import type { ImageMeta } from '../api/imagesApi';
import { getApiErrorMessage } from '../api/httpClient';
import { useAuth } from '../contexts/AuthContext';

interface UseImagesValue {
  images: ImageMeta[];
  loading: boolean;
  error: string;
  uploadImage: (file: Blob, filename: string, derivedFromImageId: number | null) => Promise<ImageMeta>;
  deleteImage: (imageId: number) => Promise<void>;
  refresh: () => Promise<void>;
}

/**
 * ViewModel over imagesApi for one project's image gallery. Resets whenever
 * the route's projectId or the signed-in viewer changes, waits for the initial
 * session probe before the first load, and race-guards every async result via
 * a ref so responses for a stale project never clobber current state.
 */
export function useImages(projectId: number | null): UseImagesValue {
  // Latest projectId; async callbacks compare against it so responses that
  // arrive after the user navigated elsewhere are discarded.
  const projectIdRef = useRef<number | null>(projectId);
  projectIdRef.current = projectId;

  // Project pages sit outside <RequireAuth> for public viewing, so this hook
  // subscribes to auth state itself: the image list must load with the final
  // viewer identity (login/logout included), never a transient one.
  const auth = useAuth();
  const authLoading = auth.loading;
  const viewerUserId = auth.user === null ? null : auth.user.userId;

  const [images, setImages] = useState<ImageMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    setImages([]);
    setError('');
    setLoading(true);

    if (projectId === null) {
      setLoading(false);
      return;
    }

    // Wait for the initial session probe so viewability is judged with the
    // final viewer identity instead of a transient unauthenticated state.
    if (authLoading) {
      return;
    }

    let cancelled = false;
    imagesApi
      .list(projectId)
      .then((list) => {
        if (!cancelled) {
          setImages(list);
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

  // Bound to THIS hook's projectId (not the live ref) so a call that starts
  // on project 1 can never post to project 2 after the user navigates; the
  // ref check only guards the local state update afterwards.
  const uploadImage = useCallback(
    async (file: Blob, filename: string, derivedFromImageId: number | null): Promise<ImageMeta> => {
      if (projectId === null) {
        throw new Error('Images can only be uploaded inside a project');
      }
      const targetProjectId = projectId;
      const created = await imagesApi.upload(targetProjectId, file, filename.trim(), derivedFromImageId);
      if (projectIdRef.current !== targetProjectId) {
        return created;
      }
      // The API lists newest first, so a fresh upload goes to the front.
      setImages((current) => [created, ...current]);
      setError('');
      return created;
    },
    [projectId],
  );

  const deleteImage = useCallback(
    async (imageId: number): Promise<void> => {
      if (projectId === null) {
        throw new Error('Images can only be deleted inside a project');
      }
      const targetProjectId = projectId;
      await imagesApi.deleteImage(imageId);
      if (projectIdRef.current !== targetProjectId) {
        return;
      }
      setImages((current) => {
        const next: ImageMeta[] = [];
        for (const image of current) {
          if (image.imageId === imageId) {
            continue;
          }
          if (image.derivedFromImageId === imageId) {
            next.push({ ...image, derivedFromImageId: null });
          } else {
            next.push(image);
          }
        }
        return next;
      });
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
      const list = await imagesApi.list(activeProjectId);
      if (projectIdRef.current !== activeProjectId) {
        return;
      }
      setImages(list);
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
    images,
    loading,
    error,
    uploadImage,
    deleteImage,
    refresh,
  };
}
