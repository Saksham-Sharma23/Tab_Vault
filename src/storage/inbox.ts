import { createGroup, readIndex } from './repo';
import type { GroupMeta, Item } from './schema';

/**
 * The shared landing place for one-off saves.
 *
 * Saving a single tab used to mint a whole group named after that tab's title, so a week of
 * quick saves left a vault full of one-item groups called things like "Example Domain". The
 * right-click-a-link path never did this — it appended to an Inbox — which meant the same
 * intent produced two different results depending on which menu you used.
 *
 * Both paths now come here.
 */
export const INBOX_NAME = 'Inbox';

/** Matches on name, case-insensitively, so a user-renamed "inbox" is still found. */
export function findInbox(groups: readonly GroupMeta[]): GroupMeta | undefined {
  return groups.find((group) => group.name.toLowerCase() === INBOX_NAME.toLowerCase());
}

/**
 * The Inbox, created on first use.
 *
 * Returns the metadata only — the caller does the writing, so this stays usable both by
 * `capture()` (which must write and then verify before touching tabs) and by the simpler
 * single-link path.
 */
export async function ensureInbox(seed: Item[] = []): Promise<GroupMeta> {
  const index = await readIndex();
  const existing = findInbox(index.groups);
  if (existing) return existing;
  return createGroup({ name: INBOX_NAME, color: 'blue', kind: 'manual' }, seed);
}

/**
 * Whether a capture of this size should land in the Inbox rather than its own group.
 *
 * One tab is a bookmark-shaped action; a windowful is a session. Only the latter is worth a
 * group of its own.
 */
export function shouldUseInbox(itemCount: number): boolean {
  return itemCount === 1;
}
