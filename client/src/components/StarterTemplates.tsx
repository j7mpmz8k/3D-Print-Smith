import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import type { ProjectDetail } from '../api/projectsApi';
import { getApiErrorMessage } from '../api/httpClient';
import { STARTER_TEMPLATES, type StarterTemplate } from '../lib/starterTemplates';
import ErrorBanner from './ErrorBanner';
import './StarterTemplates.css';

interface StarterTemplatesProps {
  onCreateTemplate: (title: string, scadCode: string | null) => Promise<ProjectDetail>;
}

function TemplateIcon(props: { templateId: string }) {
  switch (props.templateId) {
    case 'phone-stand':
      return (
        <svg viewBox="0 0 28 28" width="24" height="24" aria-hidden="true">
          <path
            d="M5 23h18M9 23V16M13 23l5-17M15 15l4 8"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case 'snap-box':
      return (
        <svg viewBox="0 0 28 28" width="24" height="24" aria-hidden="true">
          <rect
            x="5"
            y="10"
            width="18"
            height="13"
            rx="2"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          />
          <path
            d="M7 10V7.5A1.5 1.5 0 0 1 8.5 6h11A1.5 1.5 0 0 1 21 7.5V10"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          />
        </svg>
      );
    case 'keychain':
      return (
        <svg viewBox="0 0 28 28" width="24" height="24" aria-hidden="true">
          <rect
            x="4"
            y="8"
            width="20"
            height="12"
            rx="6"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          />
          <circle cx="10" cy="14" r="2.2" fill="none" stroke="currentColor" strokeWidth="2" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 28 28" width="24" height="24" aria-hidden="true">
          <path
            d="M14 5v12m0-12-4 4m4-4 4 4M5 18v3a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-3"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}

export default function StarterTemplates(props: StarterTemplatesProps) {
  const navigate = useNavigate();
  const [creatingId, setCreatingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  async function handleSelect(template: StarterTemplate): Promise<void> {
    if (creatingId !== null) {
      return;
    }
    setError('');
    setCreatingId(template.id);
    try {
      const created = await props.onCreateTemplate(template.title, template.scadCode);
      if (isMountedRef.current) {
        const query = template.openTab === 'cad' ? '?tab=cad' : '';
        navigate(`/projects/${created.projectId}${query}`);
      }
    } catch (caught) {
      if (isMountedRef.current) {
        setError(getApiErrorMessage(caught));
      }
    } finally {
      if (isMountedRef.current) {
        setCreatingId(null);
      }
    }
  }

  return (
    <section className="starter-templates" aria-label="Start from a template">
      <div className="starter-templates-head">
        <h2 className="starter-templates-title">Start from a template</h2>
        <span className="muted starter-templates-hint">
          One click opens an editable 3D model or CAD importer
        </span>
      </div>
      <ErrorBanner message={error} />
      <div className="starter-templates-grid">
        {STARTER_TEMPLATES.map((template) => {
          const isCreating = creatingId === template.id;
          return (
            <button
              key={template.id}
              type="button"
              className="card starter-template-card"
              disabled={creatingId !== null}
              onClick={() => handleSelect(template)}
            >
              <div className="starter-template-top">
                <span className="starter-template-icon">
                  <TemplateIcon templateId={template.id} />
                </span>
                <span className="starter-template-badge">{template.badge}</span>
              </div>
              <div className="starter-template-body">
                <span className="starter-template-name">
                  {isCreating ? 'Creating…' : template.title}
                </span>
                <span className="starter-template-subtitle muted">{template.subtitle}</span>
              </div>
            </button>
          );
        })}
      </div>
    </section>
  );
}
