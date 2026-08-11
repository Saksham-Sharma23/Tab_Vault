import type { Item } from '@/storage/schema';

/**
 * Query parameters that identify a campaign rather than a page. Two URLs differing
 * only in these are the same link arriving from two places, so they are stripped
 * before comparison.
 */
const TRACKING_PARAMS = [
  'fbclid',
  'gclid',
  'dclid',
  'msclkid',
  'yclid',
  'igshid',
  'mc_cid',
  'mc_eid',
  'ref',
  'ref_src',
  'ref_url',
  'si',
  'spm',
  '_ga',
  '_gl',
  'vero_id',
  'oly_enc_id',
  'oly_anon_id',
];

const TRACKING_PREFIXES = ['utm_', 'pk_', 'hsa_', 'at_'];

function isTrackingParam(name: string): boolean {
  const key = name.toLowerCase();
  return TRACKING_PARAMS.includes(key) || TRACKING_PREFIXES.some((p) => key.startsWith(p));
}

/**
 * A comparison key for "is this the same link?".
 *
 * This is the module most able to silently eat a link, so it only ever normalises
 * things that cannot change which page you land on:
 *
 *  - scheme and host are case-insensitive by spec
 *  - a default port means the same thing as no port
 *  - a bare trailing slash on the root path is noise
 *  - campaign parameters do not select content
 *  - parameter *order* does not select content, so they are sorted
 *
 * The fragment is deliberately KEPT: single-page apps route on it, so `#/inbox` and
 * `#/sent` are genuinely different pages. Anything that fails to parse is returned
 * trimmed and lowercased rather than thrown away.
 */
export function normalizeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return trimmed.toLowerCase();
  }

  // Only http(s) has the semantics assumed below; leave anything else alone.
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return trimmed.toLowerCase();
  }

  url.protocol = url.protocol.toLowerCase();
  url.hostname = url.hostname.toLowerCase();
  if (
    (url.protocol === 'http:' && url.port === '80') ||
    (url.protocol === 'https:' && url.port === '443')
  ) {
    url.port = '';
  }

  const kept = [...url.searchParams.entries()].filter(([name]) => !isTrackingParam(name));
  kept.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  url.search = '';
  for (const [name, value] of kept) url.searchParams.append(name, value);

  if (url.pathname === '/') url.pathname = '';

  return url.toString();
}

/** Pages that belong to the browser or to this extension, never worth saving. */
const INTERNAL_SCHEMES = [
  'chrome:',
  'chrome-extension:',
  'chrome-search:',
  'chrome-untrusted:',
  'devtools:',
  'edge:',
  'brave:',
  'opera:',
  'vivaldi:',
  'about:',
  'view-source:',
  'moz-extension:',
];

export function isInternalUrl(raw: string): boolean {
  const value = raw.trim().toLowerCase();
  if (!value) return true;
  // `file:` is intentionally absent — a local PDF or doc is a link worth keeping.
  return INTERNAL_SCHEMES.some((scheme) => value.startsWith(scheme));
}

/** Keeps the first occurrence of each distinct link, preserving order. */
export function dedupeByUrl<T extends { url: string }>(entries: T[]): T[] {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const key = normalizeUrl(entry.url);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function urlKeySet(items: Item[]): Set<string> {
  return new Set(items.map((item) => normalizeUrl(item.url)));
}

export interface DedupeResult<T> {
  fresh: T[];
  duplicates: T[];
}

/**
 * Splits incoming links into those the vault has never seen and those it already
 * holds. Callers report the duplicate count rather than discarding it silently —
 * "saved 18, skipped 4 duplicates" is information the user needs to trust the tool.
 */
export function splitAgainst<T extends { url: string }>(
  incoming: T[],
  existing: Set<string>,
): DedupeResult<T> {
  const fresh: T[] = [];
  const duplicates: T[] = [];
  const seen = new Set(existing);

  for (const entry of incoming) {
    const key = normalizeUrl(entry.url);
    if (seen.has(key)) {
      duplicates.push(entry);
    } else {
      seen.add(key);
      fresh.push(entry);
    }
  }

  return { fresh, duplicates };
}
