import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type {
  AiModelOption,
  AiSettingsSaveInput,
  AiSettingsSummary,
  AiTestResult,
} from '../api/aiSettingsApi';
import { getApiErrorMessage } from '../api/httpClient';
import ErrorBanner from './ErrorBanner';
import './AiSettingsForm.css';

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const GEMINI_MODEL = 'gemini-2.5-flash';
const VENICE_BASE_URL = 'https://api.venice.ai/api/v1';
const VENICE_MODEL = 'qwen3-vl-235b-a22b';
const STRATA_BASE_URL = 'http://localhost:18080/v1';
const STRATA_MODEL = 'qwen4-35b-a3b-ud-q4_k_xl';

interface AiSettingsFormProps {
  settings: AiSettingsSummary | null;
  saveSettings: (input: AiSettingsSaveInput) => Promise<AiSettingsSummary>;
  deleteKey: () => Promise<AiSettingsSummary | null>;
  testConnection: () => Promise<AiTestResult>;
  listModels: () => Promise<AiModelOption[]>;
}

function filterModelOptions(models: AiModelOption[], query: string): AiModelOption[] {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) {
    return models;
  }
  const matched: AiModelOption[] = [];
  for (const option of models) {
    if (
      option.id.toLowerCase().includes(normalized)
      || option.label.toLowerCase().includes(normalized)
    ) {
      matched.push(option);
    }
  }
  return matched;
}

export default function AiSettingsForm(props: AiSettingsFormProps) {
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [statusError, setStatusError] = useState('');
  const [statusNote, setStatusNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [loadedModels, setLoadedModels] = useState<AiModelOption[] | null>(null);
  const [loadedModelsBaseUrl, setLoadedModelsBaseUrl] = useState('');
  const [modelFilter, setModelFilter] = useState('');

  const mountedRef = useRef(true);
  const baseUrlRef = useRef(baseUrl);
  baseUrlRef.current = baseUrl;
  const loadedModelsBaseUrlRef = useRef(loadedModelsBaseUrl);
  loadedModelsBaseUrlRef.current = loadedModelsBaseUrl;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const busy = submitting || testing || deleting || loadingModels;
  const connectionDirty = props.settings === null
    || baseUrl.trim() !== props.settings.baseUrl
    || apiKey.trim().length > 0;
  const isDirty = props.settings === null
    || connectionDirty
    || model.trim() !== props.settings.model;
  const trimmedBaseUrl = baseUrl.trim();
  const isGeminiUrl = trimmedBaseUrl === GEMINI_BASE_URL;
  const isVeniceUrl = trimmedBaseUrl === VENICE_BASE_URL;

  useEffect(() => {
    if (props.settings !== null) {
      setBaseUrl(props.settings.baseUrl);
      setModel(props.settings.model);
      if (
        loadedModelsBaseUrlRef.current.length > 0
        && props.settings.baseUrl !== loadedModelsBaseUrlRef.current
      ) {
        setLoadedModels(null);
        setLoadedModelsBaseUrl('');
        setModelFilter('');
      }
    }
  }, [props.settings]);

  function updateBaseUrl(nextBaseUrl: string): void {
    setBaseUrl(nextBaseUrl);
    if (loadedModels !== null && nextBaseUrl.trim() !== loadedModelsBaseUrl) {
      setLoadedModels(null);
      setLoadedModelsBaseUrl('');
      setModelFilter('');
    }
  }

  async function handleSave(formEvent: FormEvent<HTMLFormElement>): Promise<void> {
    formEvent.preventDefault();
    if (busy) {
      return;
    }
    const nextBaseUrl = baseUrl.trim();
    if (!/^https?:\/\//i.test(nextBaseUrl)) {
      setStatusError('Base URL must start with http:// or https://.');
      return;
    }
    if (model.trim().length === 0) {
      setStatusError('Enter a model name.');
      return;
    }
    setStatusError('');
    setStatusNote('');
    setSubmitting(true);
    try {
      await props.saveSettings({ baseUrl: nextBaseUrl, model: model.trim(), apiKey: apiKey.trim() });
      if (!mountedRef.current) {
        return;
      }
      setApiKey('');
      setStatusNote('Settings saved.');
    } catch (caught) {
      if (mountedRef.current) {
        setStatusError(getApiErrorMessage(caught));
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }

  async function handleRemoveKey(): Promise<void> {
    if (busy) {
      return;
    }
    if (!window.confirm('Remove the stored API key? Paid providers will need a new key afterwards.')) {
      return;
    }
    setDeleting(true);
    setStatusError('');
    setStatusNote('');
    try {
      await props.deleteKey();
      if (!mountedRef.current) {
        return;
      }
      setApiKey('');
      setStatusNote('API key removed.');
    } catch (caught) {
      if (mountedRef.current) {
        setStatusError(getApiErrorMessage(caught));
      }
    } finally {
      if (mountedRef.current) {
        setDeleting(false);
      }
    }
  }

  async function handleTest(): Promise<void> {
    if (busy || isDirty) {
      return;
    }
    setStatusError('');
    setStatusNote('');
    setTesting(true);
    try {
      const result = await props.testConnection();
      if (!mountedRef.current) {
        return;
      }
      setStatusNote(`Connected to ${result.model} in ${result.latencyMs} ms.`);
    } catch (caught) {
      if (mountedRef.current) {
        setStatusError(getApiErrorMessage(caught));
      }
    } finally {
      if (mountedRef.current) {
        setTesting(false);
      }
    }
  }

  async function handleLoadModels(): Promise<void> {
    if (busy || connectionDirty) {
      return;
    }
    const targetBaseUrl = baseUrl.trim();
    setStatusError('');
    setStatusNote('');
    setLoadingModels(true);
    try {
      const models = await props.listModels();
      if (!mountedRef.current || baseUrlRef.current.trim() !== targetBaseUrl) {
        return;
      }
      setLoadedModels(models);
      setLoadedModelsBaseUrl(targetBaseUrl);
      setModelFilter('');
    } catch (caught) {
      if (mountedRef.current && baseUrlRef.current.trim() === targetBaseUrl) {
        setStatusError(getApiErrorMessage(caught));
      }
    } finally {
      if (mountedRef.current) {
        setLoadingModels(false);
      }
    }
  }

  function applyPreset(presetBaseUrl: string, presetModel: string): void {
    updateBaseUrl(presetBaseUrl);
    setModel(presetModel);
    setStatusError('');
    setStatusNote('');
  }

  function handleSelectModel(modelId: string): void {
    setModel(modelId);
    setStatusError('');
  }

  const filteredModels = loadedModels === null ? [] : filterModelOptions(loadedModels, modelFilter);

  return (
    <>
      <form className="settings-form" onSubmit={handleSave} noValidate>
        <div className="preset-row">
          <span className="preset-label">Quick fill:</span>
          <button type="button" className="btn btn-ghost preset-btn" onClick={() => applyPreset(GEMINI_BASE_URL, GEMINI_MODEL)}>Gemini (Free Key)</button>
          <button type="button" className="btn btn-ghost preset-btn" onClick={() => applyPreset(VENICE_BASE_URL, VENICE_MODEL)}>Venice AI</button>
          <button type="button" className="btn btn-ghost preset-btn" onClick={() => applyPreset(STRATA_BASE_URL, STRATA_MODEL)}>Local Strata</button>
        </div>
        {isGeminiUrl && <p className="preset-note">Free Gemini keys come from Google AI Studio (aistudio.google.com) — create one, then paste it into the API Key field.</p>}
        {isVeniceUrl && <p className="preset-note">Venice AI uses an OpenAI-compatible API key; click <strong>Load Available Models</strong> after saving to pick from your key&apos;s models — models marked <strong>Vision</strong> support reference sketches and the 3D Laser Pointer.</p>}
        <div className="field">
          <label className="field-label" htmlFor="settings-base-url">Base URL</label>
          <input id="settings-base-url" className="text-input" type="text" placeholder="https://provider.example/v1" value={baseUrl} onChange={(inputEvent) => updateBaseUrl(inputEvent.target.value)} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="settings-model">Model</label>
          <input id="settings-model" className="text-input" type="text" placeholder="model-name" value={model} onChange={(inputEvent) => setModel(inputEvent.target.value)} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="settings-api-key">API Key</label>
          <input id="settings-api-key" className="text-input" type="password" placeholder={props.settings !== null && props.settings.hasKey ? 'Leave blank to keep existing key' : 'Optional for local models'} value={apiKey} onChange={(inputEvent) => setApiKey(inputEvent.target.value)} />
          {props.settings !== null && props.settings.hasKey && props.settings.keyLast4 !== null && (
            <div className="key-row">
              <span className="key-badge">Saved (ends in ••••{props.settings.keyLast4})</span>
              <button type="button" className="btn btn-ghost btn-small" onClick={handleRemoveKey} disabled={busy}>{deleting ? 'Removing…' : 'Remove Key'}</button>
            </div>
          )}
        </div>
        <button type="submit" className="btn btn-primary settings-save" disabled={busy}>{submitting ? 'Saving…' : 'Save Settings'}</button>
      </form>
      <ErrorBanner message={statusError} />
      {statusNote.length > 0 && <p className="action-note" role="status">{statusNote}</p>}
      <div className="test-section">
        <div className="test-actions">
          <button type="button" className="btn btn-ghost" onClick={handleTest} disabled={busy || isDirty}>{testing ? 'Testing…' : 'Test Connection'}</button>
          <button type="button" className="btn btn-ghost" onClick={handleLoadModels} disabled={busy || connectionDirty}>{loadingModels ? 'Loading models…' : 'Load Available Models'}</button>
        </div>
        {props.settings !== null && connectionDirty && (
          <p className="muted test-hint">Save your Base URL or API key changes first to test or load models.</p>
        )}
        {props.settings !== null && !connectionDirty && isDirty && (
          <p className="muted test-hint">Save your model change to test connection — you can still browse available models.</p>
        )}
      </div>
      {loadedModels !== null && (
        <div className="model-picker">
          <div className="model-picker-head">
            <span className="field-label">Available Models ({filteredModels.length})</span>
            {loadedModels.length > 0 && (
              <input
                type="search"
                className="text-input model-filter-input"
                placeholder="Filter models…"
                aria-label="Filter models"
                value={modelFilter}
                onChange={(inputEvent) => setModelFilter(inputEvent.target.value)}
              />
            )}
          </div>
          {loadedModels.length === 0 && (
            <p className="muted model-picker-empty">No models returned by this provider.</p>
          )}
          {loadedModels.length > 0 && filteredModels.length === 0 && (
            <p className="muted model-picker-empty">No models match &ldquo;{modelFilter.trim()}&rdquo;.</p>
          )}
          {filteredModels.length > 0 && (
            <ul className="model-picker-list" aria-label="Available models">
              {filteredModels.map((option) => {
                const isSelected = model.trim() === option.id;
                return (
                  <li key={option.id}>
                    <button
                      type="button"
                      className={`model-picker-item${isSelected ? ' model-picker-item-selected' : ''}`}
                      onClick={() => handleSelectModel(option.id)}
                      aria-pressed={isSelected}
                    >
                      <span className="model-picker-names">
                        <span className="model-picker-label">{option.label}</span>
                        {option.label !== option.id && (
                          <span className="model-picker-id muted">{option.id}</span>
                        )}
                      </span>
                      {option.supportsVision === true && (
                        <span className="model-vision-badge">Vision</span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </>
  );
}
