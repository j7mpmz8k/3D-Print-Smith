import { useCallback, useEffect, useRef, useState } from 'react';
import { getApiErrorMessage } from '../api/httpClient';
import {
  deleteMeshAiKey,
  getMeshAiSettings,
  saveMeshAiSettings,
  testMeshAiConnection,
} from '../api/meshAiApi';
import type { MeshAiSettingsSummary, SaveMeshAiSettingsInput } from '../api/meshAiApi';

interface MeshAiSettingsState {
  settings: MeshAiSettingsSummary | null;
  loading: boolean;
  loadError: string;
  submitting: boolean;
  testing: boolean;
  deleting: boolean;
  statusError: string;
  statusNote: string;
}

interface UseMeshAiSettingsValue {
  settings: MeshAiSettingsSummary | null;
  loading: boolean;
  loadError: string;
  submitting: boolean;
  testing: boolean;
  deleting: boolean;
  busy: boolean;
  statusError: string;
  statusNote: string;
  clearStatus: () => void;
  setStatusError: (message: string) => void;
  saveSettings: (input: SaveMeshAiSettingsInput) => Promise<boolean>;
  deleteKey: () => Promise<boolean>;
  testConnection: () => Promise<void>;
}

const INITIAL_STATE: MeshAiSettingsState = {
  settings: null,
  loading: true,
  loadError: '',
  submitting: false,
  testing: false,
  deleting: false,
  statusError: '',
  statusNote: '',
};

/**
 * ViewModel over meshAiApi for the user's Organic 3D provider settings.
 * Owns initial loading, save, key removal, and connection test state with
 * unmount guards and functional state transitions.
 */
export function useMeshAiSettings(): UseMeshAiSettingsValue {
  const [state, setState] = useState<MeshAiSettingsState>(INITIAL_STATE);

  const mountedRef = useRef(true);
  const busyRef = useRef(false);
  const busy = state.loading || state.submitting || state.testing || state.deleting;
  busyRef.current = busy;

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;

    getMeshAiSettings()
      .then((loaded) => {
        if (!cancelled) {
          setState((current) => ({ ...current, settings: loaded, loadError: '' }));
        }
      })
      .catch((caught) => {
        if (!cancelled) {
          setState((current) => ({ ...current, loadError: getApiErrorMessage(caught) }));
        }
      })
      .finally(() => {
        if (!cancelled) {
          setState((current) => ({ ...current, loading: false }));
        }
      });

    return () => {
      cancelled = true;
      mountedRef.current = false;
    };
  }, []);

  const clearStatus = useCallback((): void => {
    setState((current) => ({ ...current, statusError: '', statusNote: '' }));
  }, []);

  const setStatusError = useCallback((message: string): void => {
    setState((current) => ({ ...current, statusError: message, statusNote: '' }));
  }, []);

  const saveSettings = useCallback(async (input: SaveMeshAiSettingsInput): Promise<boolean> => {
    if (busyRef.current) {
      return false;
    }
    busyRef.current = true;
    setState((current) => ({
      ...current,
      submitting: true,
      statusError: '',
      statusNote: '',
    }));
    try {
      const saved = await saveMeshAiSettings(input);
      if (!mountedRef.current) {
        return false;
      }
      setState((current) => ({
        ...current,
        settings: saved,
        statusNote: 'Organic 3D provider settings saved.',
      }));
      return true;
    } catch (caught) {
      if (mountedRef.current) {
        setState((current) => ({ ...current, statusError: getApiErrorMessage(caught) }));
      }
      return false;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setState((current) => ({ ...current, submitting: false }));
      }
    }
  }, []);

  const deleteKey = useCallback(async (): Promise<boolean> => {
    if (busyRef.current) {
      return false;
    }
    busyRef.current = true;
    setState((current) => ({
      ...current,
      deleting: true,
      statusError: '',
      statusNote: '',
    }));
    try {
      const updated = await deleteMeshAiKey();
      if (!mountedRef.current) {
        return false;
      }
      setState((current) => ({
        ...current,
        settings: updated,
        statusNote: 'Organic 3D API key removed.',
      }));
      return true;
    } catch (caught) {
      if (mountedRef.current) {
        setState((current) => ({ ...current, statusError: getApiErrorMessage(caught) }));
      }
      return false;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setState((current) => ({ ...current, deleting: false }));
      }
    }
  }, []);

  const testConnection = useCallback(async (): Promise<void> => {
    if (busyRef.current) {
      return;
    }
    busyRef.current = true;
    setState((current) => ({
      ...current,
      testing: true,
      statusError: '',
      statusNote: '',
    }));
    try {
      const result = await testMeshAiConnection();
      if (!mountedRef.current) {
        return;
      }
      if (result.ok) {
        const message = result.message.length > 0 ? result.message : 'Connected to organic 3D provider.';
        setState((current) => ({ ...current, statusNote: message }));
      } else {
        const message = result.message.length > 0 ? result.message : 'Connection test failed.';
        setState((current) => ({ ...current, statusError: message }));
      }
    } catch (caught) {
      if (mountedRef.current) {
        setState((current) => ({ ...current, statusError: getApiErrorMessage(caught) }));
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) {
        setState((current) => ({ ...current, testing: false }));
      }
    }
  }, []);

  return {
    settings: state.settings,
    loading: state.loading,
    loadError: state.loadError,
    submitting: state.submitting,
    testing: state.testing,
    deleting: state.deleting,
    busy,
    statusError: state.statusError,
    statusNote: state.statusNote,
    clearStatus,
    setStatusError,
    saveSettings,
    deleteKey,
    testConnection,
  };
}
