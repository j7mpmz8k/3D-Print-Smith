import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import CodePanel from '../components/CodePanel';
import ErrorBanner from '../components/ErrorBanner';
import ModelPreview from '../components/ModelPreview';
import ProjectHeader from '../components/ProjectHeader';
import ProjectNotFound from '../components/ProjectNotFound';
import VersionTimeline from '../components/VersionTimeline';
import { useProject } from '../hooks/useProject';
import './ProjectPage.css';

function buildDownloadFileName(title: string, versionNumber: number): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (slug.length === 0) {
    return `project-v${versionNumber}.stl`;
  }
  return `${slug}-v${versionNumber}.stl`;
}

export default function ProjectPage() {
  const params = useParams();
  const projectId = Number(params.projectId);
  const hasValidProjectId = Number.isInteger(projectId) && projectId > 0;
  const workspace = useProject(hasValidProjectId ? projectId : 0);

  const [draftCode, setDraftCode] = useState('');
  const selectedVersion = workspace.selectedVersion;

  // Sync the editable draft whenever another version's code is loaded.
  useEffect(() => {
    setDraftCode(selectedVersion === null ? '' : selectedVersion.scadCode);
  }, [selectedVersion]);

  if (!hasValidProjectId || workspace.notFound) {
    return <ProjectNotFound />;
  }
  if (workspace.project === null) {
    if (workspace.error.length > 0) {
      return (
        <main className="page project-page">
          <ErrorBanner message={workspace.error} />
          <p>
            <Link to="/">Back to Dashboard</Link>
          </p>
        </main>
      );
    }
    return (
      <main className="page project-page">
        <p className="muted">Loading project…</p>
      </main>
    );
  }

  const project = workspace.project;
  const isOwner = project.isOwner;
  const latestVersionId = project.latestVersion.versionId;
  const editingEnabled = isOwner && workspace.selectedVersionId === latestVersionId;
  const selectedVersionCode = selectedVersion === null ? '' : selectedVersion.scadCode;
  const saveDisabled = !editingEnabled || draftCode === selectedVersionCode;

  return (
    <main className="page project-page">
      <ProjectHeader project={project} onUpdate={workspace.updateProject} />
      {workspace.error.length > 0 && <ErrorBanner message={workspace.error} />}
      <div className="project-layout">
        <section className="preview-pane card" aria-label="3D preview">
          {selectedVersion === null ? (
            <p className="muted preview-loading">Loading version preview…</p>
          ) : (
            <ModelPreview
              scadCode={selectedVersionCode}
              downloadFileName={buildDownloadFileName(project.title, selectedVersion.versionNumber)}
            />
          )}
        </section>
        <VersionTimeline
          versions={workspace.versions}
          selectedVersionId={workspace.selectedVersionId}
          latestVersionId={latestVersionId}
          isOwner={isOwner}
          onSelect={workspace.selectVersion}
          onRestore={workspace.restoreVersion}
        />
      </div>
      {selectedVersion === null ? (
        <p className="muted project-code-loading">Loading version code…</p>
      ) : (
        <CodePanel
          code={draftCode}
          readOnly={!editingEnabled}
          saveDisabled={saveDisabled}
          onChange={setDraftCode}
          onSave={workspace.saveManualVersion}
        />
      )}
    </main>
  );
}
