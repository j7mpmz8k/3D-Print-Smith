import { useEffect, useState } from 'react';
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

export default function CodePanel(props: CodePanelProps) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // A freshly loaded code (version switch or restore) invalidates any inline
  // save error left over from the previously edited version.
  useEffect(() => {
    setError('');
  }, [props.code]);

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
      </header>
      <ErrorBanner message={error} />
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
