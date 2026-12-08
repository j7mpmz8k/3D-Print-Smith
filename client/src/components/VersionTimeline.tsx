import { useEffect, useRef, useState } from 'react';
import { getApiErrorMessage } from '../api/httpClient';
import type { VersionSummary } from '../api/versionsApi';
import { getVersionThumbnailUrl } from '../api/versionsApi';
import ErrorBanner from './ErrorBanner';
import VersionDiffModal from './VersionDiffModal';
import './VersionTimeline.css';

interface VersionTimelineProps {
  projectId: number;
  versions: VersionSummary[];
  selectedVersionId: number | null;
  latestVersionId: number;
  isOwner: boolean;
  onSelect: (versionId: number) => void;
  onRestore: (versionId: number) => Promise<void>;
}

const EXPANDABLE_PROMPT_MIN_LENGTH = 36;
const COPY_FEEDBACK_MS = 1800;

function isExpandablePrompt(prompt: string): boolean {
  return prompt.length >= EXPANDABLE_PROMPT_MIN_LENGTH || prompt.includes('\n');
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
    case 'cad_import':
      return 'CAD Import';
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

function CubePlaceholder() {
  return (
    <svg viewBox="0 0 48 48" width="20" height="20" role="presentation" aria-hidden="true">
      <polygon points="24,5 43,14.5 43,33.5 24,43 5,33.5 5,14.5" fill="none" stroke="currentColor" strokeWidth="3" strokeLinejoin="round" />
      <polyline points="5,14.5 24,24 43,14.5" fill="none" stroke="currentColor" strokeWidth="3" strokeLinejoin="round" />
      <line x1="24" y1="24" x2="24" y2="43" stroke="currentColor" strokeWidth="3" />
    </svg>
  );
}

export default function VersionTimeline(props: VersionTimelineProps) {
  const [restoringVersionId, setRestoringVersionId] = useState<number | null>(null);
  const [failedThumbIds, setFailedThumbIds] = useState(new Set<number>());
  const [expandedPromptIds, setExpandedPromptIds] = useState(new Set<number>());
  const [copiedVersionId, setCopiedVersionId] = useState<number | null>(null);
  const [comparingVersion, setComparingVersion] = useState<VersionSummary | null>(null);
  const [error, setError] = useState('');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const projectIdRef = useRef(props.projectId);
  projectIdRef.current = props.projectId;

  function clearCopyTimer(): void {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearCopyTimer();
    };
  }, []);

  useEffect(() => {
    setRestoringVersionId(null);
    setFailedThumbIds(new Set<number>());
    setExpandedPromptIds(new Set<number>());
    setCopiedVersionId(null);
    setComparingVersion(null);
    setError('');
    clearCopyTimer();
  }, [props.projectId]);

  async function handleCopyPrompt(versionId: number, prompt: string): Promise<void> {
    clearCopyTimer();
    setError('');
    try {
      await navigator.clipboard.writeText(prompt);
      if (!mountedRef.current) {
        return;
      }
      setCopiedVersionId(versionId);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) {
          setCopiedVersionId(null);
        }
      }, COPY_FEEDBACK_MS);
    } catch {
      if (!mountedRef.current) {
        return;
      }
      setCopiedVersionId(null);
      setError('Could not copy prompt to clipboard. Select and copy it manually.');
    }
  }

  function toggleExpandedPrompt(versionId: number): void {
    setExpandedPromptIds((currentIds) => {
      const nextIds = new Set(currentIds);
      if (nextIds.has(versionId)) {
        nextIds.delete(versionId);
      } else {
        nextIds.add(versionId);
      }
      return nextIds;
    });
  }

  async function handleRestore(versionId: number): Promise<void> {
    if (restoringVersionId !== null) {
      return;
    }
    const targetProjectId = props.projectId;
    setRestoringVersionId(versionId);
    setError('');
    try {
      await props.onRestore(versionId);
    } catch (caught) {
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        setError(getApiErrorMessage(caught));
      }
    } finally {
      if (mountedRef.current && projectIdRef.current === targetProjectId) {
        setRestoringVersionId(null);
      }
    }
  }

  if (props.versions.length === 0) {
    return (
      <aside className="version-timeline card" aria-label="Versions">
        <h2 className="panel-title">Versions</h2>
        <p className="muted version-timeline-empty">No versions yet.</p>
      </aside>
    );
  }

  const versionNumberById = new Map<number, number>();
  let latestVersion: VersionSummary | null = null;
  for (const version of props.versions) {
    versionNumberById.set(version.versionId, version.versionNumber);
    if (version.versionId === props.latestVersionId) {
      latestVersion = version;
    }
  }

  return (
    <aside className="version-timeline card" aria-label="Versions">
      <h2 className="panel-title">Versions</h2>
      <ErrorBanner message={error} />
      <ol className="version-list">
        {props.versions.map((version) => {
          const isSelected = version.versionId === props.selectedVersionId;
          const isLatest = version.versionId === props.latestVersionId;
          const isRestoring = restoringVersionId === version.versionId;
          const showVersionThumb = version.hasThumbnail && !failedThumbIds.has(version.versionId);
          const promptText = version.prompt;
          const canExpandPrompt = promptText !== null && isExpandablePrompt(promptText);
          const isPromptExpanded = canExpandPrompt && expandedPromptIds.has(version.versionId);
          const isPromptCopied = copiedVersionId === version.versionId;
          const itemClasses = `version-item${isSelected ? ' version-item-selected' : ''}`;
          const parentVersionNumber =
            version.parentVersionId !== null
              ? versionNumberById.get(version.parentVersionId)
              : undefined;
          const branchedFromNumber =
            parentVersionNumber !== undefined && parentVersionNumber !== version.versionNumber - 1
              ? parentVersionNumber
              : null;

          return (
            <li key={version.versionId} className={itemClasses}>
              <button
                type="button"
                className="version-item-main"
                aria-current={isSelected ? 'true' : undefined}
                onClick={() => props.onSelect(version.versionId)}
              >
                <span className="timeline-thumb">
                  {showVersionThumb ? (
                    <img
                      className="timeline-thumb-img"
                      src={getVersionThumbnailUrl(version.versionId)}
                      alt={`Version ${version.versionNumber} preview`}
                      onError={() => {
                        setFailedThumbIds((currentIds) => {
                          const nextIds = new Set(currentIds);
                          nextIds.add(version.versionId);
                          return nextIds;
                        });
                      }}
                    />
                  ) : (
                    <CubePlaceholder />
                  )}
                </span>
                <span className="version-item-details">
                  <span className="version-item-top">
                    <span className={`version-source version-source-${version.source}`}>
                      {sourceLabel(version.source)}
                    </span>
                    <span className="version-number muted">v{version.versionNumber}</span>
                    {branchedFromNumber !== null && (
                      <span className="version-branch-badge">from v{branchedFromNumber}</span>
                    )}
                    {isLatest && <span className="version-latest-badge">Latest</span>}
                  </span>
                  <span className="version-time muted">{formatRelativeTime(version.createdAt)}</span>
                </span>
              </button>
              {promptText !== null && (
                <div className="version-prompt-section">
                  <p
                    className={`version-prompt${isPromptExpanded ? ' version-prompt-expanded' : ''}`}
                    title={promptText}
                  >
                    “{promptText}”
                  </p>
                  <div className="version-prompt-controls">
                    {canExpandPrompt && (
                      <button
                        type="button"
                        className="version-prompt-toggle"
                        aria-expanded={isPromptExpanded}
                        onClick={() => toggleExpandedPrompt(version.versionId)}
                      >
                        {isPromptExpanded ? 'Show less' : 'Show full prompt'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="version-prompt-toggle version-prompt-copy"
                      aria-label={`Copy prompt for version ${version.versionNumber}`}
                      onClick={() => handleCopyPrompt(version.versionId, promptText)}
                    >
                      {isPromptCopied ? 'Copied!' : 'Copy prompt'}
                    </button>
                  </div>
                </div>
              )}
              {!isLatest && (latestVersion !== null || props.isOwner) && (
                <div className="version-item-actions">
                  {latestVersion !== null && (
                    <button
                      type="button"
                      className="btn btn-ghost version-action-btn"
                      onClick={() => setComparingVersion(version)}
                    >
                      Compare
                    </button>
                  )}
                  {props.isOwner && (
                    <button
                      type="button"
                      className="btn btn-ghost version-action-btn"
                      onClick={() => handleRestore(version.versionId)}
                      disabled={restoringVersionId !== null}
                    >
                      {isRestoring ? 'Restoring…' : 'Restore'}
                    </button>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ol>

      {comparingVersion !== null && latestVersion !== null && (
        <VersionDiffModal
          projectId={props.projectId}
          leftVersion={comparingVersion}
          rightVersion={latestVersion}
          onClose={() => setComparingVersion(null)}
        />
      )}
    </aside>
  );
}
