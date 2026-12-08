import { useCallback, useEffect, useRef, useState } from 'react';
import { aiSettingsApi } from '../api/aiSettingsApi';
import type {
  AiModelOption,
  AiSettingsSaveInput,
  AiSettingsSummary,
  AiTestResult,
  AiUsageKind,
  AiUsageSummary,
} from '../api/aiSettingsApi';
import { getApiErrorMessage, isAbortError } from '../api/httpClient';

interface UsageCache {
  llm: AiUsageSummary | null;
  mesh: AiUsageSummary | null;
}

interface UseAiSettingsValue {
  settings: AiSettingsSummary | null;
  loading: boolean;
  error: string;
  saveSettings: (input: AiSettingsSaveInput) => Promise<AiSettingsSummary>;
  deleteKey: () => Promise<AiSettingsSummary | null>;
  testConnection: () => Promise<AiTestResult>;
  listModels: () => Promise<AiModelOption[]>;
  usageKind: AiUsageKind;
  selectUsageKind: (kind: AiUsageKind) => void;
  usage: AiUsageSummary | null;
  usageLoading: boolean;
  usageError: string;
  refreshUsage: () => Promise<void>;
}

export function useAiSettings(): UseAiSettingsValue {
  const [settings, setSettings] = useState<AiSettingsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [usageKind, setUsageKind] = useState<AiUsageKind>('llm');
  const [usageByKind, setUsageByKind] = useState<UsageCache>({ llm: null, mesh: null });
  const [usageLoading, setUsageLoading] = useState(true);
  const [usageError, setUsageError] = useState('');

  const mountedRef = useRef(true);
  const usageKindRef = useRef<AiUsageKind>('llm');
  const usageRequestIdRef = useRef(0);
  const usageAbortRef = useRef<AbortController | null>(null);

  const loadUsage = useCallback(async (targetKind: AiUsageKind): Promise<void> => {
    if (usageAbortRef.current !== null) {
      usageAbortRef.current.abort();
    }
    const controller = new AbortController();
    usageAbortRef.current = controller;
    usageRequestIdRef.current += 1;
    const requestId = usageRequestIdRef.current;
    setUsageLoading(true);
    setUsageError('');
    try {
      const loaded = await aiSettingsApi.getUsage(targetKind, controller.signal);
      if (!mountedRef.current || usageRequestIdRef.current !== requestId) {
        return;
      }
      setUsageByKind((current) => {
        if (targetKind === 'llm') {
          return { llm: loaded, mesh: current.mesh };
        }
        return { llm: current.llm, mesh: loaded };
      });
      setUsageError('');
    } catch (caught) {
      if (isAbortError(caught) || !mountedRef.current || usageRequestIdRef.current !== requestId) {
        return;
      }
      setUsageError(getApiErrorMessage(caught));
    } finally {
      if (usageAbortRef.current === controller) {
        usageAbortRef.current = null;
      }
      if (mountedRef.current && usageRequestIdRef.current === requestId) {
        setUsageLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;

    aiSettingsApi
      .get()
      .then((loaded) => {
        if (!cancelled) {
          setSettings(loaded);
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

    void loadUsage(usageKindRef.current);

    return () => {
      cancelled = true;
      mountedRef.current = false;
      if (usageAbortRef.current !== null) {
        usageAbortRef.current.abort();
        usageAbortRef.current = null;
      }
    };
  }, [loadUsage]);

  const selectUsageKind = useCallback(
    (nextKind: AiUsageKind): void => {
      if (nextKind === usageKindRef.current) {
        return;
      }
      usageKindRef.current = nextKind;
      setUsageKind(nextKind);
      void loadUsage(nextKind);
    },
    [loadUsage],
  );

  const refreshUsage = useCallback(async (): Promise<void> => {
    await loadUsage(usageKindRef.current);
  }, [loadUsage]);

  const saveSettings = useCallback(async (input: AiSettingsSaveInput): Promise<AiSettingsSummary> => {
    const saved = await aiSettingsApi.save(input);
    setSettings(saved);
    return saved;
  }, []);

  const deleteKey = useCallback(async (): Promise<AiSettingsSummary | null> => {
    const updated = await aiSettingsApi.deleteKey();
    setSettings(updated);
    return updated;
  }, []);

  const testConnection = useCallback(async (): Promise<AiTestResult> => {
    return aiSettingsApi.testConnection();
  }, []);

  const listModels = useCallback(async (): Promise<AiModelOption[]> => {
    return aiSettingsApi.listModels();
  }, []);

  const usage = usageKind === 'llm' ? usageByKind.llm : usageByKind.mesh;

  return {
    settings,
    loading,
    error,
    saveSettings,
    deleteKey,
    testConnection,
    listModels,
    usageKind,
    selectUsageKind,
    usage,
    usageLoading,
    usageError,
    refreshUsage,
  };
}
