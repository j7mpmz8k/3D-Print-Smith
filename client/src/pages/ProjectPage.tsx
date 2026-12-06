import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import CodePanel from '../components/CodePanel';
import ErrorBanner from '../components/ErrorBanner';
import ImagePanel from '../components/ImagePanel';
import ModelPreview from '../components/ModelPreview';
import ProjectHeader from '../components/ProjectHeader';
import ProjectNotFound from '../components/ProjectNotFound';
import VersionTimeline from '../components/VersionTimeline';
import { useProject } from '../hooks/useProject';
import './ProjectPage.css';

// Route IDs are positive 32-bit integers; anything else can never resolve.
const PROJECT_ID_PATTERN = /^[1-9]\d*$/;
const MAX_PROJECT_ID = 2147483647;

function parseProjectId(rawProjectId: string | undefined): number {
  if (rawProjectId === undefined || !PROJECT_ID_PATTERN.test(rawProjectId)) {
    return 0;
  }
  const parsed = Number(rawProjectId);
  return parsed <= MAX_PROJECT_ID ? parsed : 0;
}

function buildDownloadFileName(title: string, versionNumber: number): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug.length === 0 ? `project-v${versionNumber}.stl` : `${slug}-v${versionNumber}.stl`;
}

export default function ProjectPage() {
  const projectId = parseProjectId(useParams().projectId);
  const workspace = useProject(projectId);
  const [draftCode, setDraftCode] = useState('');
  const selectedVersion = workspace.selectedVersion;
  const previewVersion = workspace.previewVersion;

  useEffect(() => {
    setDraftCode(selectedVersion === null ? '' : selectedVersion.scadCode);
  }, [selectedVersion]);

  if (projectId === 0 || workspace.notFound) {
    return <ProjectNotFound />;
  }
  if (workspace.project === null) {
    return (
      <main className="page project-page">
        {workspace.error.length > 0 ? (
          <><ErrorBanner message={workspace.error} /><p><Link to="/">Back to Dashboard</Link></p></>
        ) : (
          <p className="muted">Loading project…</p>
        )}
      </main>
    );
  }

  const project = workspace.project;
  const latestVersionId = project.latestVersion.versionId;
  const editingEnabled = project.isOwner && workspace.selectedVersionId === latestVersionId;
  const selectedVersionCode = selectedVersion === null ? '' : selectedVersion.scadCode;
  const hasUnsavedCode = draftCode !== selectedVersionCode;
  const saveDisabled = !editingEnabled || selectedVersion === null || draftCode === selectedVersion.scadCode;
  const previewCode = previewVersion === null ? '' : previewVersion.scadCode;
  const downloadName = buildDownloadFileName(project.title, previewVersion === null ? 0 : previewVersion.versionNumber);

  return (
    <main className="page project-page">
      <ProjectHeader project={project} onUpdate={workspace.updateProject} />
      {workspace.error.length > 0 && <ErrorBanner message={workspace.error} />}
      <div className="project-layout">
        <ImagePanel
          projectId={project.projectId}
          isOwner={project.isOwner}
          editingEnabled={editingEnabled}
          hasUnsavedCode={hasUnsavedCode}
          currentVersion={project.latestVersion}
          onSaveVersion={workspace.saveVersion}
        />
        <section className="preview-pane card" aria-label="3D preview">
          <ModelPreview scadCode={previewCode} downloadFileName={downloadName} />
        </section>
        <VersionTimeline
          versions={workspace.versions} selectedVersionId={workspace.selectedVersionId}
          latestVersionId={latestVersionId} isOwner={project.isOwner}
          onSelect={workspace.selectVersion} onRestore={workspace.restoreVersion}
        />
      </div>
      {selectedVersion !== null && (
        <CodePanel
          code={draftCode} readOnly={!editingEnabled} saveDisabled={saveDisabled}
          onChange={setDraftCode} onSave={workspace.saveManualVersion}
        />
      )}
      {selectedVersion === null && workspace.error.length === 0 && (
        <p className="muted project-code-loading">Loading version code…</p>
      )}
    </main>
  );
}
