import {
  appendItems,
  createGroup,
  hardDeleteGroup,
  readGroupItems,
  readIndex,
  readManyGroupItems,
  readUrlIndex,
  removeItemsSilently,
} from '@/storage/repo';
import type { Item, SaveAction } from '@/storage/schema';
import { applySaveAction, type ActionOutcome } from '@/tabs/actions';
import { restoreUrls } from '@/tabs/restore';
import {
  collectTabs,
  draftsToItems,
  filterDrafts,
  readNativeGroups,
  suggestGroupColor,
  suggestGroupName,
  type TabDraft,
} from '@/tabs/collect';
import { normalizeUrl, splitAgainst } from '@/tabs/dedupe';
import { hasUrl } from '@/storage/urlIndex';
import { ensureInbox, findInbox, shouldUseInbox } from '@/storage/inbox';

/**
 * A capture request.
 *
 * Modelled as a discriminated union so the scopes that need an argument cannot be built
 * without it. `scope: 'group'` with no `nativeGroupId` used to be representable, and it meant
 * "close every ungrouped tab in the browser".
 */
export type CaptureRequest = (
  | { scope: 'window' | 'all-windows' | 'current-tab' | 'highlighted' }
  | { scope: 'group'; nativeGroupId: number }
  | { scope: 'tabs'; tabIds: number[] }
) & {
  action: SaveAction;
  /** Append into this group instead of creating one. */
  targetGroupId?: string;
  name?: string;
};

export interface CaptureResult {
  groupId: string;
  groupName: string;
  /** Ids of the items written, so an undo knows exactly what to take back out. */
  itemIds: string[];
  createdGroup: boolean;
  saved: number;
  duplicates: number;
  /** Tabs that were filtered out by the pinned/internal settings. */
  filtered: number;
  /**
   * Tabs left open because their link could not be confirmed in the vault. Always reported:
   * silently under-delivering here is how the user learns not to trust the tool.
   */
  keptOpen: number;
  outcome: ActionOutcome;
  /** URLs of tabs that were closed, so an undo can reopen them. */
  closedUrls: string[];
}

export class NothingToCaptureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NothingToCaptureError';
  }
}

export class VaultWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VaultWriteError';
  }
}

function scopeOptions(request: CaptureRequest) {
  if (request.scope === 'group') return { nativeGroupId: request.nativeGroupId };
  if (request.scope === 'tabs') return { tabIds: request.tabIds };
  return {};
}

/**
 * Captures tabs into the vault and then applies the chosen action to the real tabs.
 *
 * The ordering here is the single most important thing in the extension:
 *
 *     collect -> filter -> dedupe -> write -> VERIFY -> only then touch tabs
 *
 * The `VERIFY` step is new, and it is what makes the promise real. Awaiting a write only
 * proves the API call resolved; re-reading the shard proves the bytes are actually on disk.
 * And critically, a tab is closed only when ITS OWN url is confirmed present — never because
 * a dedupe pass inferred that a copy exists somewhere. That inference is what closed tabs
 * whose links were never written.
 */
export async function capture(request: CaptureRequest): Promise<CaptureResult> {
  const index = await readIndex();
  const { settings } = index;

  const collected = await collectTabs(request.scope, scopeOptions(request));
  if (collected.length === 0) throw new NothingToCaptureError('No tabs to save.');

  const drafts = filterDrafts(collected, settings);
  const filtered = collected.length - drafts.length;
  if (drafts.length === 0) {
    throw new NothingToCaptureError(
      filtered > 0 ? 'Every open tab was skipped by your filters.' : 'No tabs to save.',
    );
  }

  const target = request.targetGroupId
    ? index.groups.find((g) => g.id === request.targetGroupId)
    : undefined;

  // Dedupe. Scope defaults to the destination group: a link that already lives under
  // "Reading" is still worth filing under today's session, and skipping it there used to be
  // paired with closing the tab anyway.
  let fresh = drafts;
  let duplicates = 0;
  if (settings.dedupeOnSave) {
    const known = new Set<string>();
    if (settings.dedupeScope === 'vault') {
      const urls = await readUrlIndex();
      for (const key of Object.keys(urls)) known.add(key);
    } else if (target) {
      for (const item of await readGroupItems(target.id)) known.add(normalizeUrl(item.url));
    }
    const split = splitAgainst(drafts, known);
    fresh = split.fresh;
    duplicates = split.duplicates.length;
  }

  const nativeGroups = await readNativeGroups(drafts);
  const items: Item[] = draftsToItems(fresh);

  // --- the write. Nothing below this line may run if it rejects. ---
  let groupId: string;
  let groupName: string;
  let createdGroup: boolean;

  if (target) {
    if (items.length > 0) await appendItems(target.id, items);
    groupId = target.id;
    groupName = target.name;
    createdGroup = false;
  } else if (
    !request.name?.trim() &&
    shouldUseInbox(drafts.length) &&
    // A Chrome tab group the user themselves named is not an ad-hoc single save, even when
    // it currently holds one tab — they already decided what it is called and what belongs
    // in it. Only an unnamed one-off goes to the Inbox.
    !hasUserNamedGroup(drafts, nativeGroups)
  ) {
    // A single tab is a bookmark-shaped action, not a session. Giving it its own group —
    // named after the page — is how a week of quick saves turns into a vault of one-item
    // groups. It lands in the Inbox instead, the same place a right-clicked link goes.
    const inboxBefore = findInbox(index.groups);
    const inbox = await ensureInbox(inboxBefore ? [] : items);

    // `ensureInbox` seeds a brand new Inbox with the items; an existing one needs the append.
    if (inboxBefore && items.length > 0) await appendItems(inbox.id, items);

    groupId = inbox.id;
    groupName = inbox.name;
    createdGroup = false;
  } else {
    const name = request.name?.trim() || suggestGroupName(drafts, nativeGroups);
    const meta = await createGroup(
      { name, color: suggestGroupColor(drafts, nativeGroups), kind: 'session' },
      items,
    );
    groupId = meta.id;
    groupName = meta.name;
    createdGroup = true;
  }

  // --- verify the write actually landed, by reading it back ---
  if (items.length > 0) {
    const persisted = new Set((await readGroupItems(groupId)).map((item) => item.id));
    const missing = items.filter((item) => !persisted.has(item.id));
    if (missing.length > 0) {
      throw new VaultWriteError(
        'Could not confirm your links were saved, so your tabs were left open.',
      );
    }
  }

  // --- decide what may be touched, per tab, by lookup rather than inference ---
  const safeToClose = await selectSafeToClose(drafts, items);
  const keptOpen = drafts.length - safeToClose.length;

  const outcome = await applySaveAction(request.action, safeToClose);

  return {
    groupId,
    groupName,
    itemIds: items.map((item) => item.id),
    createdGroup,
    saved: items.length,
    duplicates,
    filtered,
    keptOpen,
    outcome,
    closedUrls: request.action === 'close' ? safeToClose.map((d) => d.url) : [],
  };
}

/**
 * Did these tabs come from a Chrome tab group the user gave a title to?
 *
 * That title is a filing decision they already made, so it survives the save even for a
 * single tab. An untitled group carries no such intent.
 */
function hasUserNamedGroup(
  drafts: TabDraft[],
  nativeGroups: Map<number, { title: string }>,
): boolean {
  return drafts.some((draft) => {
    const title = nativeGroups.get(draft.nativeGroupId)?.title;
    return typeof title === 'string' && title.trim().length > 0;
  });
}

/**
 * Filters drafts down to those whose URL is confirmed in the vault right now.
 *
 * `justWritten` covers this capture's own items; the URL index covers everything else, in
 * one read. A tab whose link is in neither stays open — the user can retry, which is a far
 * better outcome than a closed tab and a missing link.
 */
async function selectSafeToClose(drafts: TabDraft[], justWritten: Item[]): Promise<TabDraft[]> {
  const written = new Set(justWritten.map((item) => normalizeUrl(item.url)));
  const urls = await readUrlIndex();

  return drafts.filter((draft) => {
    const key = normalizeUrl(draft.url);
    if (!key) return false;
    return written.has(key) || hasUrl(urls, draft.url);
  });
}

/**
 * Reverses a capture: puts the tabs back, then removes what was written.
 *
 * Tabs reopen first. If the storage rollback fails afterwards the user is left with a stray
 * group they can delete, which is a far better outcome than closed tabs whose links were
 * already discarded. Reopening goes through the batched restore engine, so a failure is
 * reported rather than swallowed.
 */
export async function undoCapture(result: CaptureResult): Promise<{ reopenFailed: string[] }> {
  let reopenFailed: string[] = [];

  if (result.closedUrls.length > 0) {
    const report = await restoreUrls(result.closedUrls);
    reopenFailed = report.failed.map((failure) => failure.url);
  }

  if (result.createdGroup) {
    await hardDeleteGroup(result.groupId);
  } else if (result.itemIds.length > 0) {
    await removeItemsSilently(result.groupId, result.itemIds);
  }

  return { reopenFailed };
}

export { readManyGroupItems };
