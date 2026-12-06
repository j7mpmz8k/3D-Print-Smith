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

// Route IDs are positive 32-bit integers; anything else can never resolve.
const PROJECT_ID_PATTERN = /^[1-9]\d*$/;
const MAX_PROJECT_ID = 2147483647;

function buildDownloadFileName(title: string, versionNumber: number): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug.length === 0 ? `project-v${versionNumber}.stl` : `${slug}-v${versionNumber}.stl`;
}

export default function ProjectPage() {
  const params = useParams();
  const hasValidProjectId =
    params.projectId !== undefined &&
    PROJECT_ID_PATTERN.test(params.projectId) &&
    Number(params.projectId) <= MAX_PROJECT_ID;
  const projectId = hasValidProjectId ? Number(params.projectId) : 0;
  const workspace = useProject(projectId);

  const [draftCode, setDraftCode] = useState('');
  const selectedVersion = workspace.selectedVersion;
  const previewVersion = workspace.previewVersion;
  const previewScadCode = previewVersion === null ? '' : previewVersion.scadCode;
  const previewVersionNumber = previewVersion === null ? 0 : previewVersion.versionNumber;

  // Sync the editable draft whenever another version's code is loaded.
  useEffect(() => {
    setDraftCode(selectedVersion === null ? '' : selectedVersion.scadCode);
  }, [selectedVersion]);

  if (!hasValidProjectId || workspace.notFound) {
    return <ProjectNotFound />;
  }
  if (workspace.project === null) {
    return (
      <main className="page project-page">
        {workspace.error.length > 0 ? (
          <>
            <ErrorBanner message={workspace.error} />
            <p><Link to="/">Back to Dashboard</Link></p>
          </>
        ) : (
          <p className="muted">Loading project…</p>
        )}
      </main>
    );
  }

  const project = workspace.project;
  const latestVersionId = project.latestVersion.versionId;
  const editingEnabled = project.isOwner && workspace.selectedVersionId === latestVersionId;
  const saveDisabled =
    !editingEnabled || selectedVersion === null || draftCode === selectedVersion.scadCode;

  return (
    <main className="page project-page">
      <ProjectHeader project={project} onUpdate={workspace.updateProject} />
      {workspace.error.length > 0 && <ErrorBanner message={workspace.error} />}
      <div className="project-layout">
        <section className="preview-pane card" aria-label="3D preview">
          <ModelPreview
            scadCode={previewScadCode}
            downloadFileName={buildDownloadFileName(project.title, previewVersionNumber)}
          />
        </section>
        <VersionTimeline
          versions={workspace.versions}
          selectedVersionId={workspace.selectedVersionId}
          latestVersionId={latestVersionId}
          isOwner={project.isOwner}
          onSelect={workspace.selectVersion}
          onRestore={workspace.restoreVersion}
        />
      </div>
      {selectedVersion !== null ? (
        <CodePanel
          code={draftCode}
          readOnly={!editingEnabled}
          saveDisabled={saveDisabled}
          onChange={setDraftCode}
          onSave={workspace.saveManualVersion}
        />
      ) : null}
      {selectedVersion === null && workspace.error.length === 0 ? (
        <p className="muted project-code-loading">Loading version code…</p>
      ) : null}
    </main>
  );
}
