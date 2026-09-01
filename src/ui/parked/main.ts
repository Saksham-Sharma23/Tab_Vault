import { bootTheme } from '../theme';
import './parked.css';

/**
 * A tab that holds a URL without loading it.
 *
 * This replaces `chrome.tabs.discard()` as the default way to restore a session cheaply.
 * Discard was the wrong primitive: calling it before a tab's navigation had committed left
 * the tab blank and permanently unable to load, which is how restoring a session destroyed
 * it.
 *
 * Parking has none of that failure mode, because the real URL is not something the browser
 * has to remember for us — it is right there in this page's own query string, and therefore
 * in this tab's session history. It survives a browser restart, which discarded tabs do not
 * reliably do.
 *
 * The page costs a few KB and never touches the network.
 */

const params = new URLSearchParams(location.search);
const target = params.get('u') ?? '';
const title = params.get('t') ?? target;

/**
 * Only ever navigate to a real web page.
 *
 * The URL arrives in a query string, so it must be treated as untrusted: without this check
 * a crafted link could make the page navigate to `javascript:` and run in the extension's
 * own origin.
 */
function isNavigable(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'file:';
  } catch {
    return false;
  }
}

function hostOf(raw: string): string {
  try {
    return new URL(raw).hostname.replace(/^www\./, '');
  } catch {
    return raw;
  }
}

/** The browser's own cached icon. No favicon URL is stored and nothing is fetched. */
function faviconUrl(pageUrl: string, size = 32): string {
  const url = new URL(chrome.runtime.getURL('/_favicon/'));
  url.searchParams.set('pageUrl', pageUrl);
  url.searchParams.set('size', String(size));
  return url.toString();
}

/**
 * `replace`, not `assign`: the parked page must not sit in the back history, or going back
 * from the loaded page would land here and bounce the user forward again.
 */
function go(): void {
  if (isNavigable(target)) location.replace(target);
}

bootTheme();

// The tab strip reads this, so a parked tab is recognisable by its real title.
document.title = title || 'Parked tab';

const root = document.getElementById('parked');
const titleEl = document.getElementById('parked-title');
const hostEl = document.getElementById('parked-host');
const iconEl = document.getElementById('parked-icon') as HTMLImageElement | null;
const goEl = document.getElementById('parked-go');

if (titleEl) titleEl.textContent = title || target;
if (hostEl) hostEl.textContent = hostOf(target);
if (iconEl && target) {
  iconEl.src = faviconUrl(target);
  iconEl.addEventListener('error', () => {
    iconEl.style.visibility = 'hidden';
  });
}
if (root) root.hidden = false;

goEl?.addEventListener('click', go);

// Any deliberate interaction means the user wants the page.
document.addEventListener('click', go);
document.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') go();
});

/**
 * Load as soon as the tab is actually looked at.
 *
 * `visibilitychange` is the main signal — it fires when the user switches to this tab, which
 * is the moment they expect the real page. A tab restored into the background stays parked,
 * costing nothing, until then.
 *
 * But it is NOT sufficient on its own. A tab can become the selected tab of a window that
 * does not have OS focus (`chrome.tabs.update({ active: true })` on a background window is
 * exactly this), and in that state `visibilityState` stays `'hidden'` and no event fires.
 * The page would sit parked forever while the user looks straight at it. `pageshow` and
 * `focus` cover that case.
 */
const wakeEvents = ['visibilitychange', 'pageshow', 'focus'] as const;
for (const event of wakeEvents) {
  window.addEventListener(event, () => {
    if (document.visibilityState === 'visible' || document.hasFocus()) go();
  });
}

/**
 * The backstop, for a tab that is selected in an unfocused window.
 *
 * Nothing above fires in that state, so the only way to notice is to look. This costs one
 * cheap check a second on a page that is otherwise doing nothing, and it stops as soon as
 * the page navigates away.
 */
const poll = setInterval(() => {
  if (document.visibilityState === 'visible' || document.hasFocus()) {
    clearInterval(poll);
    go();
  }
}, 1000);

// Restored into the foreground: load immediately rather than showing a placeholder the user
// then has to click through.
if (document.visibilityState === 'visible') go();

if (!isNavigable(target)) {
  if (titleEl) titleEl.textContent = 'This link cannot be opened';
  if (hostEl) hostEl.textContent = target || 'No address was given';
  goEl?.setAttribute('hidden', '');
}
