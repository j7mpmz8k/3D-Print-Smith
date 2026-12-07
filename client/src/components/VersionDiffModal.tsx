import { useEffect, useRef, useState } from 'react';
import { getApiErrorMessage } from '../api/httpClient';
import { versionsApi } from '../api/versionsApi';
import type { VersionSummary } from '../api/versionsApi';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import { computeLineDiff } from '../lib/lineDiff';
import type { DiffLineKind, DiffSummary } from '../lib/lineDiff';
import ErrorBanner from './ErrorBanner';
import './VersionDiffModal.css';

interface VersionDiffModalProps {
  projectId: number;
  leftVersion: VersionSummary;
  rightVersion: VersionSummary;
  onClose: () => void;
}

function diffMarker(kind: DiffLineKind): string {
  switch (kind) {
    case 'add':
      return '+';
    case 'remove':
      return '-';
    case 'same':
      return ' ';
  }
}

export default function VersionDiffModal(props: VersionDiffModalProps) {
  const onClose = props.onClose;
  const projectId = props.projectId;
  const leftVersionId = props.leftVersion.versionId;
  const rightVersionId = props.rightVersion.versionId;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [diff, setDiff] = useState<DiffSummary | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useModalFocusTrap(dialogRef);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        onClose();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    setDiff(null);

    Promise.all([
      versionsApi.getVersion(projectId, leftVersionId),
      versionsApi.getVersion(projectId, rightVersionId),
    ])
      .then(([leftDetail, rightDetail]) => {
        if (cancelled) {
          return;
        }
        setDiff(computeLineDiff(leftDetail.scadCode, rightDetail.scadCode));
      })
      .catch((caught) => {
        if (cancelled) {
          return;
        }
        setError(getApiErrorMessage(caught));
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [projectId, leftVersionId, rightVersionId]);

  return (
    <div
      className="version-diff-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="version-diff-modal card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="version-diff-title"
      >
        <header className="version-diff-head">
          <div className="version-diff-heading">
            <h2 id="version-diff-title" className="version-diff-title">
              Compare v{props.leftVersion.versionNumber} → v{props.rightVersion.versionNumber}
            </h2>
            <p className="version-diff-sub muted">
              Unified OpenSCAD line diff against latest v{props.rightVersion.versionNumber}
            </p>
          </div>
          <button
            type="button"
            className="btn btn-ghost version-diff-close-icon"
            onClick={onClose}
            aria-label="Close version comparison"
          >
            ×
          </button>
        </header>

        {diff !== null && (
          <div className="version-diff-summary">
            <span className="version-diff-stat version-diff-stat-add">
              +{diff.addedCount} added
            </span>
            <span className="version-diff-stat version-diff-stat-remove">
              -{diff.removedCount} removed
            </span>
            {diff.addedCount === 0 && diff.removedCount === 0 && (
              <span className="version-diff-identical muted">No code differences</span>
            )}
          </div>
        )}

        <ErrorBanner message={error} />

        {loading && (
          <p className="version-diff-loading muted">Loading version code…</p>
        )}

        {!loading && diff !== null && (
          <div
            className="version-diff-scroll"
            role="region"
            aria-label="Unified code diff"
            tabIndex={0}
          >
            {diff.lines.length === 0 ? (
              <p className="version-diff-empty muted">Both versions are empty.</p>
            ) : (
              <div className="version-diff-lines">
                {diff.lines.map((line, index) => (
                  <div key={index} className={`version-diff-line version-diff-line-${line.kind}`}>
                    <span className="version-diff-lnum">
                      {line.oldLineNumber === null ? '' : String(line.oldLineNumber)}
                    </span>
                    <span className="version-diff-lnum">
                      {line.newLineNumber === null ? '' : String(line.newLineNumber)}
                    </span>
                    <span className="version-diff-marker" aria-hidden="true">
                      {diffMarker(line.kind)}
                    </span>
                    <code className="version-diff-code">
                      {line.text.length > 0 ? line.text : ' '}
                    </code>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <footer className="version-diff-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Close
          </button>
        </footer>
      </div>
    </div>
  );
}
