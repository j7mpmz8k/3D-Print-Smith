import { useCallback, useEffect, useState } from 'react';

type WorkshopTheme = 'light' | 'dark';

interface UseThemeValue {
  theme: WorkshopTheme;
  toggleTheme: () => void;
}

const THEME_STORAGE_KEY = '3dprintsmith-theme';

function readStoredTheme(): WorkshopTheme {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === 'dark') {
      return 'dark';
    }
  } catch {
    // Storage may be unavailable in restricted contexts; fall back to light.
  }
  return 'light';
}

function applyDocumentTheme(theme: WorkshopTheme): void {
  document.documentElement.dataset.theme = theme;
}

export function useTheme(): UseThemeValue {
  const [theme, setTheme] = useState<WorkshopTheme>(() => {
    const initialTheme = readStoredTheme();
    applyDocumentTheme(initialTheme);
    return initialTheme;
  });

  useEffect(() => {
    applyDocumentTheme(theme);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage write failures (e.g. private browsing quota).
    }
  }, [theme]);

  const toggleTheme = useCallback((): void => {
    setTheme((current) => (current === 'dark' ? 'light' : 'dark'));
  }, []);

  return { theme, toggleTheme };
}
