import AiSettingsForm from '../components/AiSettingsForm';
import ErrorBanner from '../components/ErrorBanner';
import { useAiSettings } from '../hooks/useAiSettings';
import './SettingsPage.css';

export default function SettingsPage() {
  const { settings, loading, error, saveSettings, deleteKey, testConnection } = useAiSettings();

  if (loading) {
    return <main className="page settings-page"><p className="muted">Loading settings…</p></main>;
  }

  return (
    <main className="page settings-page">
      <section className="card settings-card">
        <h1 className="settings-title">AI Settings</h1>
        <p className="settings-subtitle muted">Connect any OpenAI-compatible provider for AI code generation.</p>
        <ErrorBanner message={error} />
        <AiSettingsForm
          settings={settings}
          saveSettings={saveSettings}
          deleteKey={deleteKey}
          testConnection={testConnection}
        />
      </section>
    </main>
  );
}