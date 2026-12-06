import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import CodePanel from '../components/CodePanel';
import ErrorBanner from '../components/ErrorBanner';
import ImagePanel from '../components/ImagePanel';
import ModelPreview from '../components/ModelPreview';
import ProjectHeader from '../components/ProjectHeader';
import ProjectNotFound from '../components/ProjectNotFound';
import PromptPanel from '../components/PromptPanel';
import VersionTimeline from '../components/VersionTimeline';
import { useImages } from '../hooks/useImages';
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
  // One lifted images list: uploads/edits in ImagePanel are instantly attachable in PromptPanel.
  const images = useImages(projectId === 0 ? null : projectId);
  const [draftCode, setDraftCode] = useState('');

  useEffect(() => {
    setDraftCode(workspace.selectedVersion === null ? '' : workspace.selectedVersion.scadCode);
  }, [workspace.selectedVersion]);

  if (projectId === 0 || workspace.notFound) {
    return <ProjectNotFound />;
  }
  if (workspace.project === null) {
    return (
      <main className="page project-page">
        {workspace.error.length > 0 ? (
          <><ErrorBanner message={workspace.error} /><p><Link to="/">Back to Dashboard</Link></p></>
        ) : <p className="muted">Loading project…</p>}
      </main>
    );
  }

  const project = workspace.project;
  const isViewingLatest = project.isOwner && workspace.selectedVersionId === project.latestVersion.versionId;
  const editingEnabled = isViewingLatest && !workspace.aiGenerating;
  const hasUnsavedCode = draftCode !== (workspace.selectedVersion === null ? '' : workspace.selectedVersion.scadCode);
  const previewCode = workspace.previewVersion === null ? '' : workspace.previewVersion.scadCode;
  const saveDisabled = !editingEnabled || workspace.selectedVersion === null || draftCode === workspace.selectedVersion.scadCode;
  const downloadName = buildDownloadFileName(project.title, workspace.previewVersion === null ? 0 : workspace.previewVersion.versionNumber);

  return (
    <main className="page project-page">
      <ProjectHeader project={project} onUpdate={workspace.updateProject} />
      {workspace.error.length > 0 && <ErrorBanner message={workspace.error} />}
      <div className="project-layout">
        <ImagePanel
          projectId={project.projectId} images={images.images} loading={images.loading}
          error={images.error} isOwner={project.isOwner} editingEnabled={editingEnabled}
          hasUnsavedCode={hasUnsavedCode} currentVersion={project.latestVersion}
          onUploadImage={images.uploadImage} onSaveVersion={workspace.saveVersion}
        />
        <section className="preview-pane card" aria-label="3D preview">
          <ModelPreview scadCode={previewCode} downloadFileName={downloadName} />
        </section>
        <div className="project-right-column">
          {project.isOwner && (
            <PromptPanel
              projectId={project.projectId} images={images.images}
              editingEnabled={isViewingLatest} hasUnsavedCode={hasUnsavedCode}
              onGenerate={workspace.generateAiVersion}
            />
          )}
          <VersionTimeline
            versions={workspace.versions} selectedVersionId={workspace.selectedVersionId}
            latestVersionId={project.latestVersion.versionId} isOwner={project.isOwner && !workspace.aiGenerating}
            onSelect={workspace.selectVersion} onRestore={workspace.restoreVersion}
          />
        </div>
      </div>
      {workspace.selectedVersion !== null && (
        <CodePanel code={draftCode} readOnly={!editingEnabled} saveDisabled={saveDisabled}
          onChange={setDraftCode} onSave={workspace.saveManualVersion} />
      )}
      {workspace.selectedVersion === null && workspace.error.length === 0 && <p className="muted project-code-loading">Loading version code…</p>}
    </main>
  );
}
