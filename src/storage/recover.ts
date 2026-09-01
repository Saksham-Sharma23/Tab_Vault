import {
  groupIdFromShardKey,
  INDEX_KEY,
  isShardKey,
  readIndex,
  shardKey,
} from './repo';
import { clearStaleLock } from './mutex';
import { withStorageLock } from './mutex';
import { buildUrlIndex, URL_INDEX_KEY } from './urlIndex';
import { newId, sanitizeItems, type GroupMeta, type Item, type VaultIndex } from './schema';

/**
 * Repairs a vault whose index and shards have drifted apart.
 *
 * Before writes were serialized and atomic, two concurrent mutations could drop a group from
 * the index while leaving its `tv:g:<id>` shard on disk. The links were still there; nothing
 * in the UI could see them. This finds those shards and puts them back.
 *
 * It also fixes the cheaper drifts — counts that no longer match their shard, index entries
 * whose shard is gone, and a stale URL index — so the invariants the rest of the code assumes
 * are true again by the time anything else runs.
 *
 * Runs on install and on startup, before any other write.
 */

/**
 * Where the last repair is left for the dashboard to find.
 *
 * The reconciler runs in the service worker, often before any page is open, so it cannot
 * simply show a toast. It leaves the report here and the dashboard reads it once.
 */
export const RECOVERY_KEY = 'tv:lastRecovery';

export interface RecoveryReport {
  /** Shards that existed on disk with no index entry, now re-attached. */
  orphanedShards: number;
  /** Links inside those shards. This is the number the user actually cares about. */
  recoveredItems: number;
  /** Index entries whose shard had vanished; nothing to show, so they were dropped. */
  danglingGroups: number;
  /** Groups whose denormalised count disagreed with their shard. */
  correctedCounts: number;
  urlIndexRebuilt: boolean;
}

export function emptyReport(): RecoveryReport {
  return {
    orphanedShards: 0,
    recoveredItems: 0,
    danglingGroups: 0,
    correctedCounts: 0,
    urlIndexRebuilt: false,
  };
}

export function hasFindings(report: RecoveryReport): boolean {
  return (
    report.orphanedShards > 0 || report.danglingGroups > 0 || report.correctedCounts > 0
  );
}

function recoveredName(count: number, now: number): string {
  const stamp = new Date(now).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  return `Recovered ${count} ${count === 1 ? 'link' : 'links'} · ${stamp}`;
}

/**
 * Decides what to change, given the raw storage contents. Pure, so the repair logic can be
 * tested without a browser — this is the code that has to be right when a vault is already
 * damaged, which is the worst time to be debugging it by hand.
 */
export function planRecovery(
  index: VaultIndex,
  shards: Map<string, Item[]>,
  now = Date.now(),
): { index: VaultIndex; itemsByGroup: Map<string, Item[]>; report: RecoveryReport } {
  const report = emptyReport();
  const known = new Set(index.groups.map((g) => g.id));
  const itemsByGroup = new Map<string, Item[]>();

  // Index entries whose shard is gone. Nothing to recover; the entry only advertises links
  // that no longer exist, so it goes.
  const groups: GroupMeta[] = [];
  for (const group of index.groups) {
    const items = shards.get(group.id);
    if (items === undefined) {
      report.danglingGroups += 1;
      continue;
    }
    if (group.count !== items.length) {
      report.correctedCounts += 1;
      group.count = items.length;
    }
    groups.push(group);
    itemsByGroup.set(group.id, items);
  }

  // Shards nobody points at. These hold real links the UI stopped showing.
  for (const [groupId, items] of shards) {
    if (known.has(groupId) || items.length === 0) continue;

    report.orphanedShards += 1;
    report.recoveredItems += items.length;

    groups.push({
      id: groupId,
      name: recoveredName(items.length, now),
      color: 'yellow',
      kind: 'imported',
      createdAt: now,
      updatedAt: now,
      count: items.length,
      collapsed: false,
      // Locked, so a recovered group cannot be swept away before it has been looked at.
      locked: true,
      order: -1,
    });
    itemsByGroup.set(groupId, items);
  }

  groups.sort((a, b) => a.order - b.order);
  groups.forEach((group, i) => {
    group.order = i;
  });

  return { index: { ...index, groups }, itemsByGroup, report };
}

/**
 * Reads every storage key, repairs what is inconsistent, and writes the result atomically.
 *
 * A vault with nothing wrong costs one full read and no write at all.
 */
export async function reconcileVault(now = Date.now()): Promise<RecoveryReport> {
  // A lease left behind by a context that died mid-write would block every repair below.
  await clearStaleLock();

  return withStorageLock(async () => {
    const all = await chrome.storage.local.get(null);

    const shards = new Map<string, Item[]>();
    for (const [key, value] of Object.entries(all)) {
      if (!isShardKey(key)) continue;
      shards.set(groupIdFromShardKey(key), sanitizeItems(value));
    }

    const index = await readIndex();
    const plan = planRecovery(index, shards, now);

    const urlIndexMissing = !(URL_INDEX_KEY in all);
    if (!hasFindings(plan.report) && !urlIndexMissing) return plan.report;

    const writes: Record<string, unknown> = {
      [INDEX_KEY]: plan.index,
      [URL_INDEX_KEY]: buildUrlIndex(plan.itemsByGroup),
    };
    // Re-attached shards may need a key under their own id if it was somehow absent.
    for (const [groupId, items] of plan.itemsByGroup) {
      if (!(shardKey(groupId) in all)) writes[shardKey(groupId)] = items;
    }

    plan.report.urlIndexRebuilt = true;
    // Written with the repair itself, so a report can never describe a repair that did not
    // land.
    if (hasFindings(plan.report)) {
      writes[RECOVERY_KEY] = { at: now, report: plan.report };
    }

    await chrome.storage.local.set(writes);
    return plan.report;
  });
}

/** A fresh id for a recovered group whose own id collided. Kept for callers that need it. */
export function freshGroupId(): string {
  return newId();
}

export interface StoredRecovery {
  at: number;
  report: RecoveryReport;
}

/** Reads the last repair, if one is waiting to be shown. */
export async function readLastRecovery(): Promise<StoredRecovery | null> {
  const bag = await chrome.storage.local.get(RECOVERY_KEY);
  const raw = bag[RECOVERY_KEY] as Partial<StoredRecovery> | undefined;
  if (!raw || typeof raw.at !== 'number' || !raw.report) return null;
  return { at: raw.at, report: { ...emptyReport(), ...raw.report } };
}

/** Clears it once the user has seen it, so it is reported once and not on every load. */
export async function clearLastRecovery(): Promise<void> {
  await chrome.storage.local.remove(RECOVERY_KEY);
}
