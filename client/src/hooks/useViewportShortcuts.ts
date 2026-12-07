import { useEffect, useRef } from 'react';

interface ViewportShortcutHandlers {
  hasModel: boolean;
  onResetView: () => void;
  onToggleWireframe: () => void;
  onToggleMeasure: () => void;
  onEscape: () => void;
}

function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tagName = target.tagName;
  if (tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT') {
    return true;
  }
  if (target.isContentEditable) {
    return true;
  }
  return target.closest('.cm-content') !== null;
}

/**
 * Registers global 3D viewport keyboard shortcuts (`F` reset view, `W` toggle
 * wireframe, `M` toggle measure, `Escape` exit active tools) while ignoring
 * editable inputs, CodeMirror editors, and open modal dialogs.
 */
export function useViewportShortcuts(handlers: ViewportShortcutHandlers): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.ctrlKey || event.metaKey || event.altKey) {
        return;
      }
      if (isEditableShortcutTarget(event.target)) {
        return;
      }
      if (document.querySelector('[role="dialog"]') !== null) {
        return;
      }
      const current = handlersRef.current;
      switch (event.key) {
        case 'f':
        case 'F':
          if (current.hasModel) {
            event.preventDefault();
            current.onResetView();
          }
          break;
        case 'w':
        case 'W':
          if (current.hasModel) {
            event.preventDefault();
            current.onToggleWireframe();
          }
          break;
        case 'm':
        case 'M':
          if (current.hasModel) {
            event.preventDefault();
            current.onToggleMeasure();
          }
          break;
        case 'Escape':
          current.onEscape();
          break;
        default:
          break;
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);
}
