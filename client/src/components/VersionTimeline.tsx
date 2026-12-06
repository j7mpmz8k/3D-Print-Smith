import { useState } from 'react';
import type { VersionSummary } from '../api/versionsApi';
import { getApiErrorMessage } from '../api/httpClient';
import ErrorBanner from './ErrorBanner';
import './VersionTimeline.css';

interface VersionTimelineProps {
  versions: VersionSummary[];
  selectedVersionId: number | null;
  latestVersionId: number;
  isOwner: boolean;
  onSelect: (versionId: number) => void;
  onRestore: (versionId: number) => Promise<void>;
}

function sourceLabel(source: VersionSummary['source']): string {
  switch (source) {
    case 'lithophane':
      return 'Lithophane';
    case 'ai':
      return 'AI';
    case 'manual':
      return 'Manual';
    case 'restore':
      return 'Restore';
    case 'remix':
      return 'Remix';
    case 'image_edit':
      return 'Image edit';
    case 'blank':
      return 'Blank';
  }
}

function formatRelativeTime(isoTimestamp: string): string {
  const timestamp = new Date(isoTimestamp).getTime();
  if (Number.isNaN(timestamp)) {
    return isoTimestamp;
  }
  const minuteMs = 60000;
  const hourMs = 3600000;
  const dayMs = 86400000;
  const elapsedMs = Date.now() - timestamp;
  if (elapsedMs < minuteMs) {
    return 'just now';
  }
  if (elapsedMs < hourMs) {
    const minutes = Math.floor(elapsedMs / minuteMs);
    return `${minutes}m ago`;
  }
  if (elapsedMs < dayMs) {
    const hours = Math.floor(elapsedMs / hourMs);
    return `${hours}h ago`;
  }
  const days = Math.floor(elapsedMs / dayMs);
  if (days < 30) {
    return `${days}d ago`;
  }
  return new Date(isoTimestamp).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export default function VersionTimeline(props: VersionTimelineProps) {
  const [restoringVersionId, setRestoringVersionId] = useState<number | null>(null);
  const [error, setError] = useState('');

  async function handleRestore(versionId: number): Promise<void> {
    if (restoringVersionId !== null) {
      return;
    }
    setRestoringVersionId(versionId);
    setError('');
    try {
      await props.onRestore(versionId);
    } catch (caught) {
      setError(getApiErrorMessage(caught));
    } finally {
      setRestoringVersionId(null);
    }
  }

  if (props.versions.length === 0) {
    return (
      <aside className="version-timeline card">
        <h2 className="panel-title">Versions</h2>
        <p className="muted version-timeline-empty">No versions yet.</p>
      </aside>
    );
  }

  return (
    <aside className="version-timeline card">
      <h2 className="panel-title">Versions</h2>
      <ErrorBanner message={error} />
      <ol className="version-list">
        {props.versions.map((version) => {
          const isSelected = version.versionId === props.selectedVersionId;
          const isLatest = version.versionId === props.latestVersionId;
          const isRestoring = restoringVersionId === version.versionId;
          const itemClasses = `version-item${isSelected ? ' version-item-selected' : ''}`;
          return (
            <li key={version.versionId} className={itemClasses}>
              <button
                type="button"
                className="version-item-main"
                onClick={() => props.onSelect(version.versionId)}
              >
                <span className="version-item-top">
                  <span className={`version-source version-source-${version.source}`}>
                    {sourceLabel(version.source)}
                  </span>
                  <span className="version-number muted">v{version.versionNumber}</span>
                  {isLatest && <span className="version-latest-badge">Latest</span>}
                </span>
                {version.prompt !== null && (
                  <span className="version-prompt">“{version.prompt}”</span>
                )}
                <span className="version-time muted">{formatRelativeTime(version.createdAt)}</span>
              </button>
              {props.isOwner && !isLatest && (
                <button
                  type="button"
                  className="btn btn-ghost version-restore"
                  onClick={() => handleRestore(version.versionId)}
                  disabled={restoringVersionId !== null}
                >
                  {isRestoring ? 'Restoring…' : 'Restore'}
                </button>
              )}
            </li>
          );
        })}
      </ol>
    </aside>
  );
}
