import { useCallback, useEffect, useState } from 'react';
import { exploreApi } from '../api/exploreApi';
import type { ExploreProjectSummary } from '../api/exploreApi';
import { getApiErrorMessage } from '../api/httpClient';

interface UseExploreValue {
  searchInput: string;
  search: string;
  page: number;
  projects: ExploreProjectSummary[];
  totalCount: number;
  totalPages: number;
  loading: boolean;
  error: string;
  updateSearchInput: (nextSearchInput: string) => void;
  submitSearch: (nextSearch: string) => void;
  setPage: (nextPage: number) => void;
  refresh: () => void;
}

/**
 * ViewModel over exploreApi for the public gallery. Owns the raw search input,
 * the committed query, and the page number (reset to 1 whenever a search is
 * committed). Every list fetch is race-guarded via a cancelled cleanup flag so
 * a stale response can never overwrite the results of a newer search or page.
 */
export function useExplore(): UseExploreValue {
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPageState] = useState(1);
  const [projects, setProjects] = useState<ExploreProjectSummary[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [totalPages, setTotalPages] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    exploreApi
      .list(search, page)
      .then((result) => {
        if (cancelled) {
          return;
        }
        setProjects(result.projects);
        setTotalCount(result.totalCount);
        setTotalPages(result.totalPages);
        if (result.totalPages > 0 && page > result.totalPages) {
          setPageState(result.totalPages);
        }
      })
      .catch((caught) => {
        if (cancelled) {
          return;
        }
        setError(getApiErrorMessage(caught));
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [search, page, refreshTick]);

  const updateSearchInput = useCallback((nextSearchInput: string): void => {
    setSearchInput(nextSearchInput);
  }, []);

  const submitSearch = useCallback((nextSearch: string): void => {
    const trimmedSearch = nextSearch.trim();
    setSearchInput(trimmedSearch);
    setSearch(trimmedSearch);
    setPageState(1);
  }, []);

  const setPage = useCallback((nextPage: number): void => {
    setPageState((current) => {
      if (nextPage === current || nextPage < 1) {
        return current;
      }
      if (nextPage > totalPages && nextPage > current) {
        return current;
      }
      return nextPage;
    });
  }, [totalPages]);

  const refresh = useCallback((): void => {
    setRefreshTick((current) => current + 1);
  }, []);

  return {
    searchInput,
    search,
    page,
    projects,
    totalCount,
    totalPages,
    loading,
    error,
    updateSearchInput,
    submitSearch,
    setPage,
    refresh,
  };
}
