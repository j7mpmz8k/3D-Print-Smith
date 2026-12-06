import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import CodePanel from '../components/CodePanel';
import ErrorBanner from '../components/ErrorBanner';
import ProjectHeader from '../components/ProjectHeader';
import VersionTimeline from '../components/VersionTimeline';
import { useProject } from '../hooks/useProject';
import './ProjectPage.css';

function ProjectNotFound() {
  return (
    <main className="page project-page">
      <section className="card project-missing">
        <h1>Project not found</h1>
        <p className="muted">
          This project does not exist, was deleted, or is private.
        </p>
        <Link className="btn btn-primary" to="/">Back to Dashboard</Link>
      </section>
    </main>
  );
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
    if (selectedVersion === null) {
      setDraftCode('');
      return;
    }
    setDraftCode(selectedVersion.scadCode);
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
          {/* ModelPreview will be mounted here with props scadCode and downloadFileName. */}
          <div className="preview-placeholder">
            <p className="preview-placeholder-glyph" aria-hidden="true">◇</p>
            <p className="preview-placeholder-title">3D Preview</p>
            <p className="muted">The compiled model for the selected version will render here.</p>
          </div>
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
