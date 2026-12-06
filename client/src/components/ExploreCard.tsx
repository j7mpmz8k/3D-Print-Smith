import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { ExploreProjectSummary } from '../api/exploreApi';
import { getVersionThumbnailUrl } from '../api/versionsApi';
import './ExploreCard.css';

interface ExploreCardProps {
  project: ExploreProjectSummary;
}

function remixCountLabel(remixCount: number): string {
  if (remixCount === 1) {
    return '1 remix';
  }
  return `${remixCount} remixes`;
}

function ThumbnailPlaceholder() {
  return (
    <svg viewBox="0 0 48 48" width="44" height="44" role="presentation">
      <polygon points="24,5 43,14.5 43,33.5 24,43 5,33.5 5,14.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <polyline points="5,14.5 24,24 43,14.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <line x1="24" y1="24" x2="24" y2="43" stroke="currentColor" strokeWidth="2" />
    </svg>
  );
}

export default function ExploreCard(props: ExploreCardProps) {
  const project = props.project;
  const [failedThumbVersionId, setFailedThumbVersionId] = useState<number | null>(null);
  const showThumbnail = project.hasThumbnail && failedThumbVersionId !== project.latestVersionId;

  return (
    <article className="card explore-card">
      <Link to={`/projects/${project.projectId}`} className="explore-card-link">
        <div className="explore-card-thumb">
          {showThumbnail ? (
            <img
              className="explore-card-thumb-image"
              src={getVersionThumbnailUrl(project.latestVersionId)}
              alt={project.title}
              onError={() => setFailedThumbVersionId(project.latestVersionId)}
            />
          ) : (
            <ThumbnailPlaceholder />
          )}
        </div>
        <div className="explore-card-body">
          <h2 className="explore-card-title">{project.title}</h2>
          {project.description.trim().length > 0 && (
            <p className="explore-card-desc muted">{project.description}</p>
          )}
          <p className="explore-card-meta muted">by {project.ownerUsername}</p>
          <p className="explore-card-meta muted">
            <span>v{project.latestVersionNumber}</span>
            <span className="remix-badge">{remixCountLabel(project.remixCount)}</span>
          </p>
        </div>
      </Link>
    </article>
  );
}
