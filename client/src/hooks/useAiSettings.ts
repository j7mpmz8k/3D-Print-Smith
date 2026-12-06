import { useCallback, useEffect, useRef, useState } from 'react';
import { aiSettingsApi } from '../api/aiSettingsApi';
import type {
  AiModelOption,
  AiSettingsSaveInput,
  AiSettingsSummary,
  AiTestResult,
  AiUsageSummary,
} from '../api/aiSettingsApi';
import { getApiErrorMessage } from '../api/httpClient';

interface UseAiSettingsValue {
  settings: AiSettingsSummary | null;
  loading: boolean;
  error: string;
  saveSettings: (input: AiSettingsSaveInput) => Promise<AiSettingsSummary>;
  deleteKey: () => Promise<AiSettingsSummary | null>;
  testConnection: () => Promise<AiTestResult>;
  listModels: () => Promise<AiModelOption[]>;
  usage: AiUsageSummary | null;
  usageLoading: boolean;
  usageError: string;
  refreshUsage: () => Promise<void>;
}

export function useAiSettings(): UseAiSettingsValue {
  const [settings, setSettings] = useState<AiSettingsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [usage, setUsage] = useState<AiUsageSummary | null>(null);
  const [usageLoading, setUsageLoading] = useState(true);
  const [usageError, setUsageError] = useState('');

  const mountedRef = useRef(true);
  const usageRequestIdRef = useRef(0);

  const loadUsage = useCallback(async (): Promise<void> => {
    usageRequestIdRef.current += 1;
    const requestId = usageRequestIdRef.current;
    setUsageLoading(true);
    try {
      const loaded = await aiSettingsApi.getUsage();
      if (!mountedRef.current || usageRequestIdRef.current !== requestId) {
        return;
      }
      setUsage(loaded);
      setUsageError('');
    } catch (caught) {
      if (!mountedRef.current || usageRequestIdRef.current !== requestId) {
        return;
      }
      setUsageError(getApiErrorMessage(caught));
    } finally {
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

    void loadUsage();

    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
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

  return {
    settings,
    loading,
    error,
    saveSettings,
    deleteKey,
    testConnection,
    listModels,
    usage,
    usageLoading,
    usageError,
    refreshUsage: loadUsage,
  };
}
