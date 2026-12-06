import { useCallback, useEffect, useState } from 'react';
import { aiSettingsApi } from '../api/aiSettingsApi';
import type { AiSettingsSaveInput, AiSettingsSummary, AiTestResult } from '../api/aiSettingsApi';
import { getApiErrorMessage } from '../api/httpClient';

interface UseAiSettingsValue {
  settings: AiSettingsSummary | null;
  loading: boolean;
  error: string;
  saveSettings: (input: AiSettingsSaveInput) => Promise<AiSettingsSummary>;
  deleteKey: () => Promise<AiSettingsSummary | null>;
  testConnection: () => Promise<AiTestResult>;
}

export function useAiSettings(): UseAiSettingsValue {
  const [settings, setSettings] = useState<AiSettingsSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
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
    return () => {
      cancelled = true;
    };
  }, []);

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

  return {
    settings,
    loading,
    error,
    saveSettings,
    deleteKey,
    testConnection,
  };
}
