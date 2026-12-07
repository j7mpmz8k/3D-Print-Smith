import { useEffect, useMemo, useRef, useState } from 'react';
import { EditorView } from '@codemirror/view';
import CodeMirror from '@uiw/react-codemirror';
import { getApiErrorMessage } from '../api/httpClient';
import { extractCustomizerParams, updateCustomizerParam } from '../lib/scadParams';
import CustomizeBar from './CustomizeBar';
import ErrorBanner from './ErrorBanner';
import './CodePanel.css';

interface CodePanelProps {
  code: string;
  committedCode: string;
  resetKey: number;
  readOnly: boolean;
  saveDisabled: boolean;
  onChange: (nextCode: string) => void;
  onSliderPreview: (nextCode: string) => void;
  onSave: (scadCode: string) => Promise<void>;
}

const COPY_FEEDBACK_MS = 1800;
const CODEMIRROR_BASIC_SETUP = { lineNumbers: true, foldGutter: false };
const EDITOR_EXTENSIONS = [
  EditorView.contentAttributes.of({ 'aria-label': 'OpenSCAD code editor' }),
];

export default function CodePanel(props: CodePanelProps) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const saveActionRef = useRef<() => void>(() => {});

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
      if (mountedRef.current) {
        setError(getApiErrorMessage(caught));
      }
    } finally {
      if (mountedRef.current) {
        setSaving(false);
      }
    }
  }

  saveActionRef.current = () => {
    void handleSave();
  };

  useEffect(() => {
    if (props.readOnly) {
      return;
    }
    function handleKeyDown(event: KeyboardEvent): void {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        if (event.altKey || document.querySelector('[role="dialog"]') !== null) {
          return;
        }
        event.preventDefault();
        saveActionRef.current();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [props.readOnly]);

  const params = useMemo(() => extractCustomizerParams(props.code), [props.code]);

  function handleParamChange(name: string, nextValue: number | string | boolean): void {
    if (typeof nextValue === 'number' && !Number.isFinite(nextValue)) {
      return;
    }
    let nextCode: string;
    try {
      nextCode = updateCustomizerParam(props.code, name, nextValue);
    } catch {
      return;
    }
    if (nextCode === props.code) {
      return;
    }
    props.onChange(nextCode);
    props.onSliderPreview(nextCode);
  }

  function handleResetParams(): void {
    if (props.code === props.committedCode) {
      return;
    }
    props.onChange(props.committedCode);
    props.onSliderPreview(props.committedCode);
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
      {params.length > 0 && (
        <CustomizeBar
          params={params}
          resetKey={props.resetKey}
          readOnly={props.readOnly}
          canReset={props.code !== props.committedCode}
          onParamChange={handleParamChange}
          onReset={handleResetParams}
        />
      )}
      <div className="code-panel-editor">
        <CodeMirror
          value={props.code}
          height="240px"
          theme="none"
          readOnly={props.readOnly}
          indentWithTab={false}
          basicSetup={CODEMIRROR_BASIC_SETUP}
          extensions={EDITOR_EXTENSIONS}
          onChange={props.onChange}
        />
      </div>
    </section>
  );
}
