import type { ThemePref } from '@/storage/schema';

const MIRROR_KEY = 'tv:theme';

/**
 * The stored preference lives in chrome.storage, which is async — too late to consult
 * before the first paint. A synchronous localStorage mirror lets each page stamp the
 * right theme immediately and avoids a white flash on the way into dark mode.
 */
export function writeThemeMirror(theme: ThemePref): void {
  try {
    localStorage.setItem(MIRROR_KEY, theme);
  } catch {
    // Private modes can refuse localStorage; the page just loses the pre-paint hint.
  }
  applyTheme(theme);
}

export function readThemeMirror(): ThemePref {
  try {
    const stored = localStorage.getItem(MIRROR_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
  } catch {
    // Fall through to the system default.
  }
  return 'system';
}

/**
 * 'system' removes the attribute entirely rather than resolving it here, so the CSS
 * media query stays in charge and the page follows the OS if it changes mid-session.
 */
export function applyTheme(theme: ThemePref): void {
  const root = document.documentElement;
  if (theme === 'system') {
    root.removeAttribute('data-theme');
  } else {
    root.setAttribute('data-theme', theme);
  }
}

/** Called from each entry point before React mounts. */
export function bootTheme(): void {
  applyTheme(readThemeMirror());
}
