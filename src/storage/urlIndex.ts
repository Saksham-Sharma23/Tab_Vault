import type { Item } from './schema';
import { normalizeUrl } from '@/tabs/dedupe';

/**
 * A normalized-URL -> location map, maintained alongside the shards.
 *
 * Two jobs, and the second one is why this module exists at all:
 *
 *  1. Dedupe without reading the whole vault. `capture()` and `saveSingleLink()` used to
 *     deserialize every shard to answer "have I seen this link?" — thousands of items read
 *     to save one tab.
 *  2. Answer "is this URL in the vault *right now*?" in O(1), which is the question
 *     `capture()` must be able to answer before it is allowed to close a tab. Inferring it
 *     from a dedupe pass is what let tabs be closed without being saved.
 *
 * This is derived data. It is written atomically with the shard it describes, and the
 * reconciler rebuilds it from the shards whenever the two disagree — the shards are the
 * truth, this is only an index over them.
 */

export const URL_INDEX_KEY = 'tv:urlkeys';

export interface UrlLocation {
  groupId: string;
  itemId: string;
}

export type UrlIndex = Record<string, UrlLocation>;

export function emptyUrlIndex(): UrlIndex {
  return {};
}

/** Junk in, empty index out. A corrupt index costs a rescan, never a link. */
export function sanitizeUrlIndex(raw: unknown): UrlIndex {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyUrlIndex();

  const out: UrlIndex = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || !value || typeof value !== 'object') continue;
    const location = value as Partial<UrlLocation>;
    if (typeof location.groupId !== 'string' || !location.groupId) continue;
    if (typeof location.itemId !== 'string' || !location.itemId) continue;
    out[key] = { groupId: location.groupId, itemId: location.itemId };
  }
  return out;
}

export async function readUrlIndex(): Promise<UrlIndex> {
  const bag = await chrome.storage.local.get(URL_INDEX_KEY);
  return sanitizeUrlIndex(bag[URL_INDEX_KEY]);
}

/**
 * Rewrites every entry belonging to `groupId` to match `items`.
 *
 * Entries for other groups are left untouched, so this can be folded into a single-group
 * write without loading anything else. Pure, so the bookkeeping is testable.
 */
export function reindexGroup(index: UrlIndex, groupId: string, items: Item[]): UrlIndex {
  const next: UrlIndex = {};

  // Drop this group's old entries; keep everyone else's.
  for (const [key, location] of Object.entries(index)) {
    if (location.groupId !== groupId) next[key] = location;
  }

  for (const item of items) {
    const key = normalizeUrl(item.url);
    if (!key) continue;
    // First writer wins within a group, matching dedupeByUrl's keep-the-first rule.
    if (!(key in next)) next[key] = { groupId, itemId: item.id };
  }

  return next;
}

/** Drops every entry pointing at a group that is going away. */
export function removeGroup(index: UrlIndex, groupId: string): UrlIndex {
  const next: UrlIndex = {};
  for (const [key, location] of Object.entries(index)) {
    if (location.groupId !== groupId) next[key] = location;
  }
  return next;
}

/** Builds the whole index from scratch. The reconciler's repair path. */
export function buildUrlIndex(itemsByGroup: Map<string, Item[]>): UrlIndex {
  const index: UrlIndex = {};
  for (const [groupId, items] of itemsByGroup) {
    for (const item of items) {
      const key = normalizeUrl(item.url);
      if (!key) continue;
      if (!(key in index)) index[key] = { groupId, itemId: item.id };
    }
  }
  return index;
}

export function hasUrl(index: UrlIndex, rawUrl: string): boolean {
  const key = normalizeUrl(rawUrl);
  return key !== '' && key in index;
}

export function lookupUrl(index: UrlIndex, rawUrl: string): UrlLocation | null {
  const key = normalizeUrl(rawUrl);
  if (!key) return null;
  return index[key] ?? null;
}

/** Total distinct links in the vault, for counts that no longer need a denormalised field. */
export function countUrls(index: UrlIndex): number {
  return Object.keys(index).length;
}
