import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { AiSettingsSaveInput, AiSettingsSummary, AiTestResult } from '../api/aiSettingsApi';
import { getApiErrorMessage } from '../api/httpClient';
import ErrorBanner from './ErrorBanner';
import './AiSettingsForm.css';

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const GEMINI_MODEL = 'gemini-2.5-flash';
const STRATA_BASE_URL = 'http://localhost:18080/v1';
const STRATA_MODEL = 'qwen4-35b-a3b-ud-q4_k_xl';

interface AiSettingsFormProps {
  settings: AiSettingsSummary | null;
  saveSettings: (input: AiSettingsSaveInput) => Promise<AiSettingsSummary>;
  deleteKey: () => Promise<AiSettingsSummary | null>;
  testConnection: () => Promise<AiTestResult>;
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

  const busy = submitting || testing || deleting;
  const isDirty = props.settings === null
    || baseUrl.trim() !== props.settings.baseUrl
    || model.trim() !== props.settings.model
    || apiKey.trim().length > 0;
  const isGeminiUrl = baseUrl.trim() === GEMINI_BASE_URL;

  useEffect(() => {
    if (props.settings !== null) {
      setBaseUrl(props.settings.baseUrl);
      setModel(props.settings.model);
    }
  }, [props.settings]);

  async function handleSave(formEvent: FormEvent<HTMLFormElement>): Promise<void> {
    formEvent.preventDefault();
    if (busy) {
      return;
    }
    const trimmedBaseUrl = baseUrl.trim();
    if (!/^https?:\/\//i.test(trimmedBaseUrl)) {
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
      await props.saveSettings({ baseUrl: trimmedBaseUrl, model: model.trim(), apiKey: apiKey.trim() });
      setApiKey('');
      setStatusNote('Settings saved.');
    } catch (caught) {
      setStatusError(getApiErrorMessage(caught));
    } finally {
      setSubmitting(false);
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
      setApiKey('');
      setStatusNote('API key removed.');
    } catch (caught) {
      setStatusError(getApiErrorMessage(caught));
    } finally {
      setDeleting(false);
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
      setStatusNote(`Connected to ${result.model} in ${result.latencyMs} ms.`);
    } catch (caught) {
      setStatusError(getApiErrorMessage(caught));
    } finally {
      setTesting(false);
    }
  }

  function applyPreset(presetBaseUrl: string, presetModel: string): void {
    setBaseUrl(presetBaseUrl);
    setModel(presetModel);
    setStatusError('');
    setStatusNote('');
  }

  return (
    <>
      <form className="settings-form" onSubmit={handleSave} noValidate>
        <div className="preset-row">
          <span className="preset-label">Quick fill:</span>
          <button type="button" className="btn btn-ghost preset-btn" onClick={() => applyPreset(GEMINI_BASE_URL, GEMINI_MODEL)}>Gemini (Free Key)</button>
          <button type="button" className="btn btn-ghost preset-btn" onClick={() => applyPreset(STRATA_BASE_URL, STRATA_MODEL)}>Local Strata</button>
        </div>
        {isGeminiUrl && <p className="preset-note">Free Gemini keys come from Google AI Studio (aistudio.google.com) — create one, then paste it into the API Key field.</p>}
        <div className="field">
          <label className="field-label" htmlFor="settings-base-url">Base URL</label>
          <input id="settings-base-url" className="text-input" type="text" placeholder="https://provider.example/v1" value={baseUrl} onChange={(inputEvent) => setBaseUrl(inputEvent.target.value)} />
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
        <button type="button" className="btn btn-ghost" onClick={handleTest} disabled={busy || isDirty}>{testing ? 'Testing…' : 'Test Connection'}</button>
        {props.settings !== null && isDirty && <p className="muted test-hint">Save your changes first to test this connection.</p>}
      </div>
    </>
  );
}