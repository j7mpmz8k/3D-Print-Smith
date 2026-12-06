import { useEffect, useRef, useState } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { getApiErrorMessage } from '../api/httpClient';
import ErrorBanner from './ErrorBanner';
import './CodePanel.css';

interface CodePanelProps {
  code: string;
  readOnly: boolean;
  saveDisabled: boolean;
  onChange: (nextCode: string) => void;
  onSave: (scadCode: string) => Promise<void>;
}

const COPY_FEEDBACK_MS = 1800;

export default function CodePanel(props: CodePanelProps) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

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

  // A freshly loaded code (version switch or restore) invalidates any inline
  // save error or copy feedback left over from the previous code.
  useEffect(() => {
    setError('');
    setCopyError('');
    setCopied(false);
    clearCopyTimer();
  }, [props.code]);

  async function handleCopy(): Promise<void> {
    setCopyError('');
    clearCopyTimer();
    try {
      await navigator.clipboard.writeText(props.code);
      if (!mountedRef.current) {
        return;
      }
      setCopied(true);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) {
          setCopied(false);
        }
      }, COPY_FEEDBACK_MS);
    } catch {
      if (!mountedRef.current) {
        return;
      }
      setCopied(false);
      setCopyError('Could not copy code to clipboard. Select and copy it manually.');
    }
  }

  async function handleSave(): Promise<void> {
    if (saving || props.saveDisabled) {
      return;
    }
    setSaving(true);
    setError('');
    try {
      await props.onSave(props.code);
    } catch (caught) {
      setError(getApiErrorMessage(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="code-panel card">
      <header className="code-panel-head">
        <h2 className="panel-title">OpenSCAD Code</h2>
        <div className="code-panel-actions">
          <button
            type="button"
            className="btn btn-ghost code-panel-copy"
            onClick={handleCopy}
          >
            {copied ? 'Copied!' : 'Copy Code'}
          </button>
          {!props.readOnly && (
            <button
              type="button"
              className="btn btn-primary code-panel-save"
              onClick={handleSave}
              disabled={props.saveDisabled || saving}
            >
              {saving ? 'Saving…' : 'Save as version'}
            </button>
          )}
          {props.readOnly && <span className="code-panel-readonly muted">Read-only</span>}
        </div>
      </header>
      <ErrorBanner message={error} />
      {copyError.length > 0 && (
        <p className="code-panel-copy-error" role="status">
          {copyError}
        </p>
      )}
      <div className="code-panel-editor">
        <CodeMirror
          value={props.code}
          height="240px"
          theme="light"
          readOnly={props.readOnly}
          basicSetup={{ lineNumbers: true, foldGutter: false }}
          onChange={props.onChange}
        />
      </div>
    </section>
  );
}
