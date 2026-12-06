import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { getApiErrorMessage } from '../api/httpClient';
import ErrorBanner from '../components/ErrorBanner';
import { useAiSettings } from '../hooks/useAiSettings';
import './SettingsPage.css';

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const GEMINI_MODEL = 'gemini-2.5-flash';
const STRATA_BASE_URL = 'http://localhost:18080/v1';
const STRATA_MODEL = 'qwen4-35b-a3b-ud-q4_k_xl';

export default function SettingsPage() {
  const { settings, loading, error, saveSettings, deleteKey, testConnection } = useAiSettings();
  const [baseUrl, setBaseUrl] = useState('');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [statusError, setStatusError] = useState('');
  const [statusNote, setStatusNote] = useState('');
  const [geminiPicked, setGeminiPicked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    if (settings !== null) {
      setBaseUrl(settings.baseUrl);
      setModel(settings.model);
    }
  }, [settings]);

  async function handleSave(formEvent: FormEvent<HTMLFormElement>): Promise<void> {
    formEvent.preventDefault();
    if (submitting) {
      return;
    }
    const trimmedBaseUrl = baseUrl.trim();
    if (!trimmedBaseUrl.startsWith('http://') && !trimmedBaseUrl.startsWith('https://')) {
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
      await saveSettings({ baseUrl: trimmedBaseUrl, model: model.trim(), apiKey: apiKey.trim() });
      setApiKey('');
      setStatusNote('Settings saved.');
    } catch (caught) {
      setStatusError(getApiErrorMessage(caught));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleRemoveKey(): Promise<void> {
    if (deleting) {
      return;
    }
    if (!window.confirm('Remove the stored API key? Paid providers will need a new key afterwards.')) {
      return;
    }
    setDeleting(true);
    setStatusError('');
    setStatusNote('');
    try {
      await deleteKey();
      setApiKey('');
      setStatusNote('API key removed.');
    } catch (caught) {
      setStatusError(getApiErrorMessage(caught));
    } finally {
      setDeleting(false);
    }
  }

  async function handleTest(): Promise<void> {
    if (testing || submitting) {
      return;
    }
    setStatusError('');
    setStatusNote('');
    setTesting(true);
    try {
      const result = await testConnection();
      setStatusNote(`Connected to ${result.model} in ${result.latencyMs} ms.`);
    } catch (caught) {
      setStatusError(getApiErrorMessage(caught));
    } finally {
      setTesting(false);
    }
  }

  if (loading) {
    return <main className="page settings-page"><p className="muted">Loading settings…</p></main>;
  }

  return (
    <main className="page settings-page">
      <section className="card settings-card">
        <h1 className="settings-title">AI Settings</h1>
        <p className="settings-subtitle muted">Connect any OpenAI-compatible provider for AI code generation.</p>
        <ErrorBanner message={error} />
        <form className="settings-form" onSubmit={handleSave} noValidate>
          <div className="preset-row">
            <span className="preset-label">Quick fill:</span>
            <button type="button" className="btn btn-ghost preset-btn" onClick={() => { setBaseUrl(GEMINI_BASE_URL); setModel(GEMINI_MODEL); setGeminiPicked(true); }}>Gemini (Free Key)</button>
            <button type="button" className="btn btn-ghost preset-btn" onClick={() => { setBaseUrl(STRATA_BASE_URL); setModel(STRATA_MODEL); setGeminiPicked(false); }}>Local Strata</button>
          </div>
          {geminiPicked && <p className="preset-note">Free Gemini keys come from Google AI Studio (aistudio.google.com) — create one, then paste it into the API Key field.</p>}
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
            <input id="settings-api-key" className="text-input" type="password" placeholder={settings !== null && settings.hasKey ? 'Leave blank to keep existing key' : 'Optional for local models'} value={apiKey} onChange={(inputEvent) => setApiKey(inputEvent.target.value)} />
            {settings !== null && settings.hasKey && settings.keyLast4 !== null && (
              <div className="key-row">
                <span className="key-badge">Saved (ends in ••••{settings.keyLast4})</span>
                <button type="button" className="btn btn-ghost btn-small" onClick={handleRemoveKey} disabled={deleting}>{deleting ? 'Removing…' : 'Remove Key'}</button>
              </div>
            )}
          </div>
          <button type="submit" className="btn btn-primary settings-save" disabled={submitting}>{submitting ? 'Saving…' : 'Save Settings'}</button>
        </form>
        <ErrorBanner message={statusError} />
        {statusNote.length > 0 && <p className="action-note" role="status">{statusNote}</p>}
        <div className="test-section">
          <button type="button" className="btn btn-ghost" onClick={handleTest} disabled={settings === null || testing || submitting}>{testing ? 'Testing…' : 'Test Connection'}</button>
        </div>
      </section>
    </main>
  );
}
