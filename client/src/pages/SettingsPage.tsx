import AiSettingsForm from '../components/AiSettingsForm';
import AiUsageCard from '../components/AiUsageCard';
import ErrorBanner from '../components/ErrorBanner';
import MeshAiSettingsForm from '../components/MeshAiSettingsForm';
import { useAiSettings } from '../hooks/useAiSettings';
import './SettingsPage.css';

export default function SettingsPage() {
  const {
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
  } = useAiSettings();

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
          listModels={listModels}
        />
      </section>
      <MeshAiSettingsForm />
      <AiUsageCard
        kind={usageKind}
        onSelectKind={selectUsageKind}
        usage={usage}
        loading={usageLoading}
        error={usageError}
        onRefresh={refreshUsage}
      />
    </main>
  );
}
