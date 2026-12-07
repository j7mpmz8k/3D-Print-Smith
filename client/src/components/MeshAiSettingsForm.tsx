import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { MeshAiProvider, MeshAiSettingsSummary } from '../api/meshAiApi';
import { useMeshAiSettings } from '../hooks/useMeshAiSettings';
import ErrorBanner from './ErrorBanner';
import './MeshAiSettingsForm.css';

interface MeshProviderPreset {
  provider: MeshAiProvider;
  label: string;
  baseUrl: string;
}

const MESHY_BASE_URL = 'https://api.meshy.ai';
const TRIPO_BASE_URL = 'https://api.tripo3d.ai';
const SELF_HOSTED_BASE_URL = 'http://localhost:8085';

const MESH_PROVIDER_PRESETS: MeshProviderPreset[] = [
  { provider: 'meshy', label: 'Meshy API', baseUrl: MESHY_BASE_URL },
  { provider: 'tripo', label: 'Tripo3D API', baseUrl: TRIPO_BASE_URL },
  { provider: 'self_hosted', label: 'Self-Hosted (Hunyuan3D)', baseUrl: SELF_HOSTED_BASE_URL },
];

function parseMeshProvider(raw: string): MeshAiProvider {
  switch (raw) {
    case 'meshy':
      return 'meshy';
    case 'tripo':
      return 'tripo';
    case 'self_hosted':
      return 'self_hosted';
    default:
      return 'meshy';
  }
}

function getPresetBaseUrl(provider: MeshAiProvider): string {
  switch (provider) {
    case 'meshy':
      return MESHY_BASE_URL;
    case 'tripo':
      return TRIPO_BASE_URL;
    case 'self_hosted':
      return SELF_HOSTED_BASE_URL;
  }
}

function isKnownPresetBaseUrl(url: string): boolean {
  const trimmed = url.trim();
  for (const preset of MESH_PROVIDER_PRESETS) {
    if (preset.baseUrl === trimmed) {
      return true;
    }
  }
  return false;
}

function getApiKeyPlaceholder(settings: MeshAiSettingsSummary | null, provider: MeshAiProvider): string {
  if (settings !== null && settings.hasKey) {
    return 'Leave blank to keep existing key';
  }
  if (provider === 'self_hosted') {
    return 'Optional for keyless local servers';
  }
  return 'Paste your provider API key';
}

export default function MeshAiSettingsForm() {
  const mesh = useMeshAiSettings();
  const [provider, setProvider] = useState<MeshAiProvider>('meshy');
  const [baseUrl, setBaseUrl] = useState(MESHY_BASE_URL);
  const [apiKey, setApiKey] = useState('');

  useEffect(() => {
    if (mesh.settings !== null) {
      setProvider(mesh.settings.provider);
      setBaseUrl(mesh.settings.baseUrl);
    }
  }, [mesh.settings]);

  const trimmedBaseUrl = baseUrl.trim();
  const isDirty = mesh.settings === null
    || provider !== mesh.settings.provider
    || trimmedBaseUrl !== mesh.settings.baseUrl
    || apiKey.trim().length > 0;

  function applyPreset(preset: MeshProviderPreset): void {
    setProvider(preset.provider);
    setBaseUrl(preset.baseUrl);
    mesh.clearStatus();
  }

  function handleProviderChange(rawValue: string): void {
    const nextProvider = parseMeshProvider(rawValue);
    setProvider(nextProvider);
    if (trimmedBaseUrl.length === 0 || isKnownPresetBaseUrl(trimmedBaseUrl)) {
      setBaseUrl(getPresetBaseUrl(nextProvider));
    }
    mesh.clearStatus();
  }

  async function handleSave(formEvent: FormEvent<HTMLFormElement>): Promise<void> {
    formEvent.preventDefault();
    if (mesh.busy) {
      return;
    }
    if (!/^https?:\/\//i.test(trimmedBaseUrl)) {
      mesh.setStatusError('Base URL must start with http:// or https://.');
      return;
    }
    const saved = await mesh.saveSettings({ provider, baseUrl: trimmedBaseUrl, apiKey: apiKey.trim() });
    if (saved) {
      setApiKey('');
    }
  }

  async function handleRemoveKey(): Promise<void> {
    if (mesh.busy) {
      return;
    }
    if (!window.confirm('Remove the stored organic 3D API key? Hosted providers will need a new key afterwards.')) {
      return;
    }
    const removed = await mesh.deleteKey();
    if (removed) {
      setApiKey('');
    }
  }

  async function handleTest(): Promise<void> {
    if (mesh.busy || isDirty || mesh.settings === null) {
      return;
    }
    await mesh.testConnection();
  }

  return (
    <section className="card settings-card mesh-settings-card" aria-labelledby="mesh-ai-settings-title">
      <h2 id="mesh-ai-settings-title" className="mesh-settings-title">Organic 3D Mesh Provider</h2>
      <p className="settings-subtitle muted">
        Optional 3D diffusion provider for organic figurines, characters, and sculpts (separate from your OpenSCAD LLM above).
      </p>
      <ErrorBanner message={mesh.loadError} />

      {mesh.loading ? (
        <p className="muted mesh-settings-loading">Loading organic 3D settings…</p>
      ) : (
        <>
          <form className="settings-form" onSubmit={handleSave} noValidate>
            <div className="preset-row" role="group" aria-label="Organic 3D provider presets">
              <span className="preset-label">Quick fill:</span>
              {MESH_PROVIDER_PRESETS.map((preset) => {
                const isActive = provider === preset.provider && trimmedBaseUrl === preset.baseUrl;
                return (
                  <button
                    key={preset.provider}
                    type="button"
                    className={`btn btn-ghost preset-btn${isActive ? ' mesh-preset-btn-active' : ''}`}
                    aria-pressed={isActive}
                    onClick={() => applyPreset(preset)}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            {provider === 'meshy' && (
              <p className="preset-note">
                Create an API key at <strong>meshy.ai</strong> (Dashboard -&gt; API Keys) and paste it below. Supports both Text-to-3D and Image-to-3D.
              </p>
            )}
            {provider === 'tripo' && (
              <p className="preset-note">
                Create an API key at <strong>platform.tripo3d.ai</strong> and paste it below. Strong on character figurines; supports Text-to-3D and Image-to-3D.
              </p>
            )}
            {provider === 'self_hosted' && (
              <p className="preset-note">
                Connect to a local Hunyuan3D server (e.g. via SSH tunnel{' '}
                <code className="mesh-preset-code">ssh -L 8085:127.0.0.1:8085 pc</code>
                ). Leave API key blank for keyless local servers.
              </p>
            )}

            <div className="field">
              <label className="field-label" htmlFor="mesh-settings-provider">Provider</label>
              <select id="mesh-settings-provider" className="text-input" value={provider} disabled={mesh.busy}
                onChange={(inputEvent) => handleProviderChange(inputEvent.target.value)}>
                <option value="meshy">Meshy API</option>
                <option value="tripo">Tripo3D API</option>
                <option value="self_hosted">Self-Hosted (Hunyuan3D)</option>
              </select>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="mesh-settings-base-url">Base URL</label>
              <input id="mesh-settings-base-url" className="text-input" type="text" placeholder="https://api.meshy.ai"
                value={baseUrl} onChange={(inputEvent) => setBaseUrl(inputEvent.target.value)} disabled={mesh.busy} />
            </div>

            <div className="field">
              <label className="field-label" htmlFor="mesh-settings-api-key">API Key</label>
              <input id="mesh-settings-api-key" className="text-input" type="password" value={apiKey} disabled={mesh.busy}
                placeholder={getApiKeyPlaceholder(mesh.settings, provider)}
                onChange={(inputEvent) => setApiKey(inputEvent.target.value)} />
              {mesh.settings !== null && mesh.settings.hasKey && (
                <div className="key-row">
                  <span className="key-badge">
                    {mesh.settings.keyLast4 !== null ? `Saved (ends in ••••${mesh.settings.keyLast4})` : 'Saved API key'}
                  </span>
                  <button type="button" className="btn btn-ghost btn-small" onClick={handleRemoveKey} disabled={mesh.busy}>
                    {mesh.deleting ? 'Removing…' : 'Remove Key'}
                  </button>
                </div>
              )}
            </div>

            <button type="submit" className="btn btn-primary settings-save" disabled={mesh.busy}>
              {mesh.submitting ? 'Saving…' : 'Save Settings'}
            </button>
          </form>

          <ErrorBanner message={mesh.statusError} />
          {mesh.statusNote.length > 0 && <p className="action-note" role="status">{mesh.statusNote}</p>}

          <div className="test-section">
            <div className="test-actions">
              <button type="button" className="btn btn-ghost" onClick={handleTest}
                disabled={mesh.busy || isDirty || mesh.settings === null}>
                {mesh.testing ? 'Testing…' : 'Test Connection'}
              </button>
            </div>
            {mesh.settings === null && (
              <p className="muted test-hint">Save a provider configuration first to test the connection.</p>
            )}
            {mesh.settings !== null && isDirty && (
              <p className="muted test-hint">Save your changes first to test the connection.</p>
            )}
          </div>
        </>
      )}
    </section>
  );
}
