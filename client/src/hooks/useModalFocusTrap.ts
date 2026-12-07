import { useEffect } from 'react';
import type { RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = container.querySelectorAll(FOCUSABLE_SELECTOR);
  const result: HTMLElement[] = [];
  for (const node of candidates) {
    if (!(node instanceof HTMLElement)) {
      continue;
    }
    if (node.hidden || node.getAttribute('aria-hidden') === 'true') {
      continue;
    }
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') {
      continue;
    }
    result.push(node);
  }
  return result;
}

/**
 * Moves focus into a modal dialog on open, traps Tab/Shift+Tab cycling within
 * its focusable descendants, and restores focus to the triggering element on close.
 */
export function useModalFocusTrap(dialogRef: RefObject<HTMLDivElement | null>): void {
  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;

    if (dialog !== null) {
      const focusables = getFocusableElements(dialog);
      if (focusables.length > 0) {
        focusables[0].focus();
      } else {
        dialog.focus();
      }
    }

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Tab') {
        return;
      }
      const activeDialog = dialogRef.current;
      if (activeDialog === null) {
        return;
      }
      const focusables = getFocusableElements(activeDialog);
      if (focusables.length === 0) {
        event.preventDefault();
        activeDialog.focus();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (
          active === first
          || active === activeDialog
          || !(active instanceof Node)
          || !activeDialog.contains(active)
        ) {
          event.preventDefault();
          last.focus();
        }
      } else if (
        active === last
        || !(active instanceof Node)
        || !activeDialog.contains(active)
      ) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      if (trigger !== null && trigger.isConnected) {
        trigger.focus();
      }
    };
  }, [dialogRef]);
}
