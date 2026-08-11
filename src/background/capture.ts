import {
  appendItems,
  createGroup,
  hardDeleteGroup,
  readIndex,
  readManyGroupItems,
  removeItemsSilently,
} from '@/storage/repo';
import type { Item, SaveAction } from '@/storage/schema';
import { applySaveAction, reopenUrls, type ActionOutcome } from '@/tabs/actions';
import {
  collectTabs,
  draftsToItems,
  filterDrafts,
  readNativeGroups,
  suggestGroupColor,
  suggestGroupName,
  type CaptureScope,
} from '@/tabs/collect';
import { normalizeUrl, splitAgainst } from '@/tabs/dedupe';

export interface CaptureRequest {
  scope: CaptureScope;
  action: SaveAction;
  /** Append into this group instead of creating one. */
  targetGroupId?: string;
  name?: string;
}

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

/**
 * Captures tabs into the vault and then applies the chosen action to the real tabs.
 *
 * The ordering here is the single most important thing in the extension:
 *
 *     collect -> filter -> dedupe -> write -> await -> ONLY THEN touch tabs
 *
 * Every storage write is awaited before a single tab is closed or discarded. If a
 * write rejects, this throws and the user's tabs are left exactly as they were. The
 * reverse order would trade a storage hiccup for lost links, which is the one failure
 * this extension cannot afford — it is the fear that keeps the tabs open in the first
 * place.
 */
export async function capture(request: CaptureRequest): Promise<CaptureResult> {
  const index = await readIndex();
  const { settings } = index;

  const collected = await collectTabs(request.scope);
  if (collected.length === 0) throw new NothingToCaptureError('No tabs to save.');

  const drafts = filterDrafts(collected, settings);
  const filtered = collected.length - drafts.length;
  if (drafts.length === 0) {
    throw new NothingToCaptureError(
      filtered > 0 ? 'Every open tab was skipped by your filters.' : 'No tabs to save.',
    );
  }

  // Dedupe against the whole vault, not just the destination: a link already filed
  // under "Reading" does not need a second copy under today's session. Skipped tabs
  // are still safe to close, because the link demonstrably already exists.
  let fresh = drafts;
  let duplicates = 0;
  if (settings.dedupeOnSave) {
    const shards = await readManyGroupItems(index.groups.map((g) => g.id));
    const known = new Set<string>();
    for (const items of shards.values()) {
      for (const item of items) known.add(normalizeUrl(item.url));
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

  const target = request.targetGroupId
    ? index.groups.find((g) => g.id === request.targetGroupId)
    : undefined;

  if (target) {
    if (items.length > 0) await appendItems(target.id, items);
    groupId = target.id;
    groupName = target.name;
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
  // --- the write landed. The tabs are now safe to touch. ---

  const outcome = await applySaveAction(request.action, drafts);

  return {
    groupId,
    groupName,
    itemIds: items.map((item) => item.id),
    createdGroup,
    saved: items.length,
    duplicates,
    filtered,
    outcome,
    closedUrls: request.action === 'close' ? drafts.map((d) => d.url) : [],
  };
}

/**
 * Reverses a capture: puts the tabs back, then removes what was written.
 *
 * Tabs reopen first. If the storage rollback fails afterwards the user is left with a
 * stray group they can delete, which is a far better outcome than closed tabs whose
 * links were already discarded.
 */
export async function undoCapture(result: CaptureResult): Promise<void> {
  if (result.closedUrls.length > 0) await reopenUrls(result.closedUrls);

  if (result.createdGroup) {
    await hardDeleteGroup(result.groupId);
  } else if (result.itemIds.length > 0) {
    await removeItemsSilently(result.groupId, result.itemIds);
  }
}
