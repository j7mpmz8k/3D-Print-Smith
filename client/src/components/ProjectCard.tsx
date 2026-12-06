import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { ProjectSummary } from '../api/projectsApi';
import { getApiErrorMessage } from '../api/httpClient';
import { getVersionThumbnailUrl } from '../api/versionsApi';
import ErrorBanner from './ErrorBanner';
import './ProjectCard.css';

interface ProjectCardProps {
  project: ProjectSummary;
  onDelete: (projectId: number) => Promise<void>;
}

function ThumbnailPlaceholder() {
  return (
    <div className="project-card-thumb" aria-hidden="true">
      <svg viewBox="0 0 48 48" width="44" height="44" role="presentation">
        <polygon points="24,5 43,14.5 43,33.5 24,43 5,33.5 5,14.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
        <polyline points="5,14.5 24,24 43,14.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
        <line x1="24" y1="24" x2="24" y2="43" stroke="currentColor" strokeWidth="2" />
      </svg>
    </div>
  );
}

export default function ProjectCard(props: ProjectCardProps) {
  const project = props.project;
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const [failedThumbVersionId, setFailedThumbVersionId] = useState<number | null>(null);
  const showThumbnail = project.hasThumbnail && failedThumbVersionId !== project.latestVersionId;

  async function handleDelete(): Promise<void> {
    if (deleting) {
      return;
    }
    const confirmed = window.confirm(`Delete "${project.title}" and all of its versions?`);
    if (!confirmed) {
      return;
    }
    setDeleting(true);
    setError('');
    try {
      await props.onDelete(project.projectId);
    } catch (caught) {
      setError(getApiErrorMessage(caught));
    } finally {
      setDeleting(false);
    }
  }

  const updatedLabel = new Date(project.updatedAt).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });

  return (
    <article className="card project-card">
      <Link to={`/projects/${project.projectId}`} className="project-card-link">
        {showThumbnail ? (
          <div className="project-card-thumb">
            <img
              className="project-card-thumb-img"
              src={getVersionThumbnailUrl(project.latestVersionId)}
              alt={project.title}
              onError={() => setFailedThumbVersionId(project.latestVersionId)}
            />
          </div>
        ) : (
          <ThumbnailPlaceholder />
        )}
        <div className="project-card-body">
          <h2 className="project-card-title">{project.title}</h2>
          <p className="project-card-meta muted">
            <span className={`visibility-badge visibility-${project.visibility}`}>{project.visibility}</span>
            <span>v{project.latestVersionNumber}</span>
          </p>
          <p className="project-card-meta muted">Updated {updatedLabel}</p>
        </div>
      </Link>
      <ErrorBanner message={error} />
      <button
        type="button"
        className="btn btn-ghost project-card-delete"
        onClick={handleDelete}
        disabled={deleting}
      >
        {deleting ? 'Deleting…' : 'Delete'}
      </button>
    </article>
  );
}
