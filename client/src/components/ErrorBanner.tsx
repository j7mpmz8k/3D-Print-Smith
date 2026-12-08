import { useEffect, useRef, useState } from 'react';
import './ErrorBanner.css';

interface ErrorBannerProps {
  message: string;
}

const COPY_FEEDBACK_MS = 1800;

export default function ErrorBanner(props: ErrorBannerProps) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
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

  useEffect(() => {
    setCopied(false);
    setCopyFailed(false);
    clearCopyTimer();
  }, [props.message]);

  if (props.message.length === 0) {
    return null;
  }

  async function handleCopy(): Promise<void> {
    setCopyFailed(false);
    clearCopyTimer();
    try {
      await navigator.clipboard.writeText(props.message);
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
      setCopyFailed(true);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) {
          setCopyFailed(false);
        }
      }, COPY_FEEDBACK_MS);
    }
  }

  let buttonLabel = 'Copy';
  if (copied) {
    buttonLabel = 'Copied!';
  } else if (copyFailed) {
    buttonLabel = 'Copy failed';
  }

  return (
    <div className="error-banner" role="alert">
      <span className="error-banner-text">{props.message}</span>
      <button
        type="button"
        className="error-banner-copy"
        aria-label="Copy error message"
        onClick={handleCopy}
      >
        {buttonLabel}
      </button>
    </div>
  );
}
