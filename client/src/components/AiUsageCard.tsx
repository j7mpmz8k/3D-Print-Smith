import type { AiUsageEntry, AiUsageKind, AiUsageSummary } from '../api/aiSettingsApi';
import ErrorBanner from './ErrorBanner';
import './AiUsageCard.css';

interface AiUsageCardProps {
  kind: AiUsageKind;
  onSelectKind: (kind: AiUsageKind) => void;
  usage: AiUsageSummary | null;
  loading: boolean;
  error: string;
  onRefresh: () => Promise<void>;
}

function formatEntryTokens(entry: AiUsageEntry): string {
  if (entry.promptTokens === null && entry.completionTokens === null) {
    return '—';
  }
  const promptText = entry.promptTokens === null ? '—' : entry.promptTokens.toLocaleString();
  const completionText = entry.completionTokens === null
    ? '—'
    : entry.completionTokens.toLocaleString();
  return `${promptText} / ${completionText}`;
}

function formatLatency(durationMs: number): string {
  if (durationMs < 1000) {
    return `${durationMs} ms`;
  }
  return `${(durationMs / 1000).toFixed(1)} s`;
}

function formatAverageLatency(averageLatencyMs: number | null): string {
  if (averageLatencyMs === null) {
    return '—';
  }
  return formatLatency(averageLatencyMs);
}

function formatTimestamp(isoTimestamp: string): string {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) {
    return isoTimestamp;
  }
  return parsed.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function AiUsageCard(props: AiUsageCardProps) {
  function handleRefresh(): void {
    if (props.loading) {
      return;
    }
    void props.onRefresh();
  }

  const isMesh = props.kind === 'mesh';
  const recentEntries = props.usage === null ? [] : props.usage.recent.slice(0, 10);

  return (
    <section className="card usage-card" aria-labelledby="ai-usage-title">
      <div className="usage-head">
        <div className="usage-head-copy">
          <h2 id="ai-usage-title" className="usage-title">Usage &amp; Token History</h2>
          <p className="usage-caption muted">
            {isMesh
              ? 'Tracks organic 3D mesh generation attempts and turnaround latency logged by 3DPrintSmith.'
              : 'Tracks requests and tokens logged by 3DPrintSmith (most OpenAI-compatible providers do not expose API-key quota % programmatically).'}
          </p>
        </div>
        <div className="usage-head-actions">
          <div className="usage-kind-toggle" role="group" aria-label="Usage history category">
            <button
              type="button"
              className={`usage-kind-btn${props.kind === 'llm' ? ' usage-kind-btn-active' : ''}`}
              aria-pressed={props.kind === 'llm'}
              onClick={() => props.onSelectKind('llm')}
            >
              OpenSCAD LLM
            </button>
            <button
              type="button"
              className={`usage-kind-btn${props.kind === 'mesh' ? ' usage-kind-btn-active' : ''}`}
              aria-pressed={props.kind === 'mesh'}
              onClick={() => props.onSelectKind('mesh')}
            >
              Organic 3D
            </button>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-small"
            onClick={handleRefresh}
            disabled={props.loading}
          >
            {props.loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </div>

      <ErrorBanner message={props.error} />

      {props.usage === null && props.loading && (
        <p className="muted usage-status">Loading usage…</p>
      )}

      {props.usage !== null && (
        <>
          <div className={`usage-stats-grid${isMesh ? ' usage-stats-grid-mesh' : ''}`}>
            <div className="usage-stat-tile">
              <span className="usage-stat-label muted">Total Requests</span>
              <span className="usage-stat-value">{props.usage.totalRequests.toLocaleString()}</span>
            </div>
            <div className="usage-stat-tile">
              <span className="usage-stat-label muted">Succeeded / Errors</span>
              <span className="usage-stat-value">
                {props.usage.successCount.toLocaleString()} / {props.usage.errorCount.toLocaleString()}
              </span>
            </div>
            {isMesh ? (
              <div className="usage-stat-tile">
                <span className="usage-stat-label muted">Avg Latency</span>
                <span className="usage-stat-value">
                  {formatAverageLatency(props.usage.averageLatencyMs)}
                </span>
              </div>
            ) : (
              <>
                <div className="usage-stat-tile">
                  <span className="usage-stat-label muted">Prompt Tokens</span>
                  <span className="usage-stat-value">
                    {props.usage.totalPromptTokens.toLocaleString()}
                  </span>
                </div>
                <div className="usage-stat-tile">
                  <span className="usage-stat-label muted">Completion Tokens</span>
                  <span className="usage-stat-value">
                    {props.usage.totalCompletionTokens.toLocaleString()}
                  </span>
                </div>
              </>
            )}
          </div>

          {recentEntries.length === 0 ? (
            <p className="muted usage-empty">
              {isMesh
                ? 'No Organic 3D generation requests logged yet.'
                : 'No AI generation requests logged yet.'}
            </p>
          ) : (
            <div className="usage-table-wrap">
              <table className="usage-table">
                <thead>
                  <tr>
                    <th scope="col">{isMesh ? 'Provider / Mode' : 'Model'}</th>
                    <th scope="col">Status</th>
                    {!isMesh && <th scope="col">Tokens</th>}
                    <th scope="col">Latency</th>
                    <th scope="col">Time</th>
                  </tr>
                </thead>
                <tbody>
                  {recentEntries.map((entry) => (
                    <tr key={entry.aiRequestId}>
                      <td
                        className={isMesh ? 'usage-cell-provider' : 'usage-cell-model'}
                        title={entry.model}
                      >
                        {entry.model}
                      </td>
                      <td>
                        <span
                          className={`usage-status-pill ${
                            entry.status === 'success'
                              ? 'usage-status-success'
                              : 'usage-status-error'
                          }`}
                        >
                          {entry.status === 'success' ? 'Success' : 'Error'}
                        </span>
                      </td>
                      {!isMesh && (
                        <td className="usage-cell-mono" title="Prompt / Completion tokens">
                          {formatEntryTokens(entry)}
                        </td>
                      )}
                      <td className="usage-cell-mono">{formatLatency(entry.durationMs)}</td>
                      <td className="usage-cell-time muted">{formatTimestamp(entry.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
