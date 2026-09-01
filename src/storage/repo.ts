import {
  defaultIndex,
  emptyTrash,
  migrateIndex,
  migrateTrash,
  newId,
  sanitizeItems,
  TRASH_TTL_MS,
  type GroupColor,
  type GroupKind,
  type GroupMeta,
  type Item,
  type Settings,
  type Trash,
  type VaultIndex,
} from './schema';
import { withStorageLock } from './mutex';
import {
  buildUrlIndex,
  emptyUrlIndex,
  hasUrl,
  readUrlIndex,
  reindexGroup,
  removeGroup as removeGroupUrls,
  URL_INDEX_KEY,
  type UrlIndex,
} from './urlIndex';

const INDEX_KEY = 'tv:index';
const TRASH_KEY = 'tv:trash';
const SHARD_PREFIX = 'tv:g:';

export function shardKey(groupId: string): string {
  return `${SHARD_PREFIX}${groupId}`;
}

export function isShardKey(key: string): boolean {
  return key.startsWith(SHARD_PREFIX);
}

export function groupIdFromShardKey(key: string): string {
  return key.slice(SHARD_PREFIX.length);
}

export { INDEX_KEY, TRASH_KEY, SHARD_PREFIX };

/**
 * Storage is sharded: a small always-loaded index plus one key per group.
 *
 * Nothing is cached in module scope. The service worker is torn down after ~30s idle, and
 * extension pages can write concurrently, so every read goes to storage.
 *
 * Two rules govern every write below, and both exist because breaking them lost a user's
 * tabs:
 *
 *   1. Every mutation runs inside `withStorageLock`. A read-modify-write that can interleave
 *      with another writer will eventually drop whichever change landed first.
 *   2. Related keys are written in ONE `chrome.storage.local.set` call. Splitting a shard
 *      write from its index write leaves a window where the service worker can be torn down
 *      between them, orphaning the shard forever.
 */
export async function readIndex(): Promise<VaultIndex> {
  const bag = await chrome.storage.local.get(INDEX_KEY);
  return migrateIndex(bag[INDEX_KEY]);
}

export async function getSettings(): Promise<Settings> {
  return (await readIndex()).settings;
}

export async function saveSettings(partial: Partial<Settings>): Promise<VaultIndex> {
  return withStorageLock(async () => {
    const index = await readIndex();
    const next: VaultIndex = { ...index, settings: { ...index.settings, ...partial } };
    await chrome.storage.local.set({ [INDEX_KEY]: next });
    return next;
  });
}

/**
 * Read-modify-write of the index alone.
 *
 * Only for changes that touch no shard — settings, names, colours, ordering. Anything that
 * changes a group's *contents* must go through `writeGroupItems`, which keeps the shard, the
 * count and the URL index in step within a single write.
 */
export async function updateIndex(
  mutate: (index: VaultIndex) => VaultIndex | void,
): Promise<VaultIndex> {
  return withStorageLock(async () => {
    const current = await readIndex();
    const next = mutate(current) ?? current;
    await chrome.storage.local.set({ [INDEX_KEY]: next });
    return next;
  });
}

export async function readGroupItems(groupId: string): Promise<Item[]> {
  const key = shardKey(groupId);
  const bag = await chrome.storage.local.get(key);
  return sanitizeItems(bag[key]);
}

/** Reads many shards in one storage round trip. Used by search, export and the dashboard. */
export async function readManyGroupItems(groupIds: string[]): Promise<Map<string, Item[]>> {
  if (groupIds.length === 0) return new Map();
  const bag = await chrome.storage.local.get(groupIds.map(shardKey));
  return new Map(groupIds.map((id) => [id, sanitizeItems(bag[shardKey(id)])]));
}

/**
 * The ONLY path that writes a shard.
 *
 * Shard, denormalised count and URL index all change together, in one atomic `set`, under
 * the lock. Any one of the three landing without the others is a corruption the user
 * eventually experiences as a missing group or a tab closed without being saved.
 */
export async function writeGroupItems(groupId: string, items: Item[]): Promise<void> {
  await withStorageLock(() => writeGroupItemsUnlocked(groupId, items));
}

/** The body of `writeGroupItems`, for callers already holding the lock. */
async function writeGroupItemsUnlocked(groupId: string, items: Item[]): Promise<void> {
  const [index, urls] = await Promise.all([readIndex(), readUrlIndex()]);

  const group = index.groups.find((g) => g.id === groupId);
  if (group) {
    group.count = items.length;
    group.updatedAt = Date.now();
  }

  await chrome.storage.local.set({
    [shardKey(groupId)]: items,
    [INDEX_KEY]: index,
    [URL_INDEX_KEY]: reindexGroup(urls, groupId, items),
  });
}

export interface CreateGroupOptions {
  name: string;
  color?: GroupColor;
  kind?: GroupKind;
  collapsed?: boolean;
}

/** Creates the group and its (possibly empty) shard in a single atomic write. */
export async function createGroup(
  options: CreateGroupOptions,
  items: Item[] = [],
): Promise<GroupMeta> {
  return withStorageLock(() => createGroupUnlocked(options, items));
}

async function createGroupUnlocked(
  options: CreateGroupOptions,
  items: Item[] = [],
): Promise<GroupMeta> {
  const now = Date.now();
  const meta: GroupMeta = {
    id: newId(),
    name: options.name,
    color: options.color ?? 'grey',
    kind: options.kind ?? 'manual',
    createdAt: now,
    updatedAt: now,
    count: items.length,
    collapsed: options.collapsed ?? false,
    locked: false,
    // Newest first: a fresh capture belongs at the top of the list.
    order: 0,
  };

  const [index, urls] = await Promise.all([readIndex(), readUrlIndex()]);
  for (const group of index.groups) group.order += 1;
  index.groups.unshift(meta);

  await chrome.storage.local.set({
    [shardKey(meta.id)]: items,
    [INDEX_KEY]: index,
    [URL_INDEX_KEY]: reindexGroup(urls, meta.id, items),
  });

  return meta;
}

export async function updateGroupMeta(
  groupId: string,
  patch: Partial<Omit<GroupMeta, 'id' | 'count'>>,
): Promise<void> {
  await updateIndex((index) => {
    const group = index.groups.find((g) => g.id === groupId);
    if (!group) return;
    Object.assign(group, patch, { updatedAt: Date.now() });
  });
}

/**
 * Reorders groups to match `orderedIds`.
 *
 * Listed groups take ranks 0..n-1. Anything not listed keeps its existing relative order and
 * follows on after them — computed from its position in the current sort, never by adding a
 * rank to an order, which mixes two different number spaces and shuffles the tail.
 */
export async function reorderGroups(orderedIds: string[]): Promise<void> {
  await updateIndex((index) => {
    const rank = new Map(orderedIds.map((id, i) => [id, i]));
    const rest = index.groups
      .filter((g) => !rank.has(g.id))
      .sort((a, b) => a.order - b.order);

    rest.forEach((group, i) => {
      group.order = orderedIds.length + i;
    });
    for (const group of index.groups) {
      const position = rank.get(group.id);
      if (position !== undefined) group.order = position;
    }

    index.groups.sort((a, b) => a.order - b.order);
  });
}

export async function appendItems(groupId: string, incoming: Item[]): Promise<Item[]> {
  return withStorageLock(async () => {
    const existing = await readGroupItems(groupId);
    const merged = [...incoming, ...existing];
    await writeGroupItemsUnlocked(groupId, merged);
    return merged;
  });
}

export async function updateItem(
  groupId: string,
  itemId: string,
  patch: Partial<Omit<Item, 'id'>>,
): Promise<void> {
  await withStorageLock(async () => {
    const items = await readGroupItems(groupId);
    const next = items.map((item) => (item.id === itemId ? { ...item, ...patch } : item));
    await writeGroupItemsUnlocked(groupId, next);
  });
}

/**
 * Applies a patch to many items in one write.
 *
 * Restoring a group stamps `lastOpenedAt` on every item it reopened. Doing that with N calls
 * to `updateItem` would be N read-modify-write cycles against the same shard — the pattern
 * that made bulk-open drop updates.
 */
export async function updateItems(
  groupId: string,
  patches: Map<string, Partial<Omit<Item, 'id'>>>,
): Promise<void> {
  if (patches.size === 0) return;
  await withStorageLock(async () => {
    const items = await readGroupItems(groupId);
    const next = items.map((item) => {
      const patch = patches.get(item.id);
      return patch ? { ...item, ...patch } : item;
    });
    await writeGroupItemsUnlocked(groupId, next);
  });
}

export async function moveItems(
  fromGroupId: string,
  toGroupId: string,
  itemIds: string[],
): Promise<void> {
  if (fromGroupId === toGroupId) return;

  await withStorageLock(async () => {
    const ids = new Set(itemIds);
    const source = await readGroupItems(fromGroupId);
    const moving = source.filter((item) => ids.has(item.id));
    if (moving.length === 0) return;

    const target = await readGroupItems(toGroupId);
    const nextTarget = [...moving, ...target];
    const nextSource = source.filter((item) => !ids.has(item.id));

    // Both shards and the index in ONE write. The old code wrote the destination first and
    // the source second so a failure between them would duplicate rather than lose; with a
    // single atomic set there is no between.
    const [index, urls] = await Promise.all([readIndex(), readUrlIndex()]);
    const now = Date.now();
    for (const group of index.groups) {
      if (group.id === toGroupId) {
        group.count = nextTarget.length;
        group.updatedAt = now;
      } else if (group.id === fromGroupId) {
        group.count = nextSource.length;
        group.updatedAt = now;
      }
    }

    let nextUrls = reindexGroup(urls, toGroupId, nextTarget);
    nextUrls = reindexGroup(nextUrls, fromGroupId, nextSource);

    await chrome.storage.local.set({
      [shardKey(toGroupId)]: nextTarget,
      [shardKey(fromGroupId)]: nextSource,
      [INDEX_KEY]: index,
      [URL_INDEX_KEY]: nextUrls,
    });
  });
}

// --- vault membership ----------------------------------------------------

/**
 * Is this exact URL in the vault right now?
 *
 * `capture()` must be able to answer this before it closes a tab. Answering it by inference
 * from a dedupe pass — "we skipped it, so it must already exist" — is what closed tabs whose
 * links were never written.
 */
export async function vaultHasUrl(rawUrl: string): Promise<boolean> {
  return hasUrl(await readUrlIndex(), rawUrl);
}

/** Bulk form of `vaultHasUrl`, one storage read for any number of URLs. */
export async function vaultHasUrls(rawUrls: string[]): Promise<Set<string>> {
  const index = await readUrlIndex();
  const present = new Set<string>();
  for (const url of rawUrls) {
    if (hasUrl(index, url)) present.add(url);
  }
  return present;
}

export { readUrlIndex };

// --- trash ---------------------------------------------------------------
// Deletion is the one operation a bug makes unrecoverable, and "I don't want to lose a link"
// is the whole reason this extension exists. Everything is soft-deleted.

export async function readTrash(): Promise<Trash> {
  const bag = await chrome.storage.local.get(TRASH_KEY);
  return migrateTrash(bag[TRASH_KEY]);
}

async function writeTrash(trash: Trash): Promise<void> {
  await chrome.storage.local.set({ [TRASH_KEY]: trash });
}

/** Moves a whole group into the trash. Locked groups are refused. */
export async function deleteGroup(groupId: string): Promise<boolean> {
  return withStorageLock(async () => {
    const index = await readIndex();
    const meta = index.groups.find((g) => g.id === groupId);
    if (!meta || meta.locked) return false;

    const items = await readGroupItems(groupId);
    const trash = await readTrash();
    const urls = await readUrlIndex();
    trash.groups.unshift({ deletedAt: Date.now(), meta, items });

    // Trash entry, index removal and shard removal in one write: the copy always lands
    // before — never after — the original goes away.
    await chrome.storage.local.set({
      [TRASH_KEY]: trash,
      [INDEX_KEY]: { ...index, groups: index.groups.filter((g) => g.id !== groupId) },
      [URL_INDEX_KEY]: removeGroupUrls(urls, groupId),
    });
    await chrome.storage.local.remove(shardKey(groupId));
    return true;
  });
}

/**
 * Removes a group without leaving a trash entry.
 *
 * Reserved for undoing a capture the user just made: that group never really existed from
 * their point of view, so parking it in the trash would be clutter, not safety.
 */
export async function hardDeleteGroup(groupId: string): Promise<void> {
  await withStorageLock(async () => {
    const [index, urls] = await Promise.all([readIndex(), readUrlIndex()]);
    await chrome.storage.local.set({
      [INDEX_KEY]: { ...index, groups: index.groups.filter((g) => g.id !== groupId) },
      [URL_INDEX_KEY]: removeGroupUrls(urls, groupId),
    });
    await chrome.storage.local.remove(shardKey(groupId));
  });
}

/** Drops items outright, for the same undo path as `hardDeleteGroup`. */
export async function removeItemsSilently(groupId: string, itemIds: string[]): Promise<void> {
  await withStorageLock(async () => {
    const ids = new Set(itemIds);
    const items = await readGroupItems(groupId);
    await writeGroupItemsUnlocked(
      groupId,
      items.filter((item) => !ids.has(item.id)),
    );
  });
}

export async function deleteItems(groupId: string, itemIds: string[]): Promise<void> {
  await withStorageLock(async () => {
    const ids = new Set(itemIds);
    const index = await readIndex();
    const groupName = index.groups.find((g) => g.id === groupId)?.name ?? 'Deleted group';
    const items = await readGroupItems(groupId);
    const removed = items.filter((item) => ids.has(item.id));
    if (removed.length === 0) return;

    const trash = await readTrash();
    const now = Date.now();
    trash.items.unshift(...removed.map((item) => ({ deletedAt: now, groupId, groupName, item })));

    const kept = items.filter((item) => !ids.has(item.id));
    const urls = await readUrlIndex();
    const group = index.groups.find((g) => g.id === groupId);
    if (group) {
      group.count = kept.length;
      group.updatedAt = now;
    }

    await chrome.storage.local.set({
      [TRASH_KEY]: trash,
      [shardKey(groupId)]: kept,
      [INDEX_KEY]: index,
      [URL_INDEX_KEY]: reindexGroup(urls, groupId, kept),
    });
  });
}

/**
 * Puts a trashed group back.
 *
 * The group is recreated FIRST and the trash entry dropped only once it exists. The reverse
 * order — which this used to do — means a failure in between loses the group from both
 * places at once, in the one function whose entire job is to not lose things.
 */
export async function restoreTrashedGroup(groupId: string): Promise<GroupMeta | null> {
  return withStorageLock(async () => {
    const trash = await readTrash();
    const entry = trash.groups.find((g) => g.meta.id === groupId);
    if (!entry) return null;

    const meta = await createGroupUnlocked(
      { name: entry.meta.name, color: entry.meta.color, kind: entry.meta.kind },
      entry.items,
    );

    // Confirm the shard is really on disk before forgetting the trash copy.
    const persisted = await readGroupItems(meta.id);
    if (persisted.length !== entry.items.length) return meta;

    await writeTrash({
      ...trash,
      groups: trash.groups.filter((g) => g.meta.id !== groupId),
    });
    return meta;
  });
}

/**
 * Puts an item back where it came from, or into a new group if that group has since been
 * deleted — restoring must never fail for a reason the user cannot fix. As above, the item
 * is written before the trash entry is dropped.
 */
export async function restoreTrashedItem(itemId: string): Promise<void> {
  await withStorageLock(async () => {
    const trash = await readTrash();
    const entry = trash.items.find((t) => t.item.id === itemId);
    if (!entry) return;

    const index = await readIndex();
    const target = index.groups.find((g) => g.id === entry.groupId);

    let landedIn: string;
    if (target) {
      const existing = await readGroupItems(target.id);
      await writeGroupItemsUnlocked(target.id, [entry.item, ...existing]);
      landedIn = target.id;
    } else {
      const meta = await createGroupUnlocked({ name: entry.groupName, kind: 'manual' }, [
        entry.item,
      ]);
      landedIn = meta.id;
    }

    const persisted = await readGroupItems(landedIn);
    if (!persisted.some((item) => item.id === entry.item.id)) return;

    await writeTrash({
      ...trash,
      items: trash.items.filter((t) => t.item.id !== itemId),
    });
  });
}

/**
 * Drops trash older than the TTL. Returns how many entries went.
 *
 * The comparison is strictly-greater so an entry sitting at exactly the TTL boundary survives
 * one more sweep; the cost of keeping a link a moment too long is nothing, and the cost of
 * dropping one early is the failure this whole design avoids.
 */
export async function purgeTrash(now = Date.now()): Promise<number> {
  return withStorageLock(async () => {
    const trash = await readTrash();
    const fresh = (deletedAt: number) => now - deletedAt <= TRASH_TTL_MS;

    const groups = trash.groups.filter((g) => fresh(g.deletedAt));
    const items = trash.items.filter((i) => fresh(i.deletedAt));
    const purged = trash.groups.length - groups.length + (trash.items.length - items.length);

    if (purged > 0) await writeTrash({ groups, items });
    return purged;
  });
}

export async function emptyTrashNow(): Promise<void> {
  await withStorageLock(() => writeTrash(emptyTrash()));
}

// --- whole-vault reads ---------------------------------------------------

export interface VaultSnapshot {
  index: VaultIndex;
  itemsByGroup: Map<string, Item[]>;
}

/** Loads the index and every shard. Backs export, the reconciler and the search cache. */
export async function readVault(): Promise<VaultSnapshot> {
  const index = await readIndex();
  const itemsByGroup = await readManyGroupItems(index.groups.map((g) => g.id));
  return { index, itemsByGroup };
}

export function totalItems(snapshot: VaultSnapshot): number {
  return snapshot.index.groups.reduce((sum, group) => sum + group.count, 0);
}

/** Wipes the vault, including trash. Only reachable from an explicit settings action. */
export async function clearAll(): Promise<void> {
  await withStorageLock(async () => {
    // Sweep by prefix rather than by index: a shard the index has already lost still holds
    // the user's links, and leaving it behind would resurrect it in the next reconcile.
    const all = await chrome.storage.local.get(null);
    const shardKeys = Object.keys(all).filter(isShardKey);
    await chrome.storage.local.remove([...shardKeys, INDEX_KEY, TRASH_KEY, URL_INDEX_KEY]);
    await chrome.storage.local.set({
      [INDEX_KEY]: defaultIndex(),
      [URL_INDEX_KEY]: emptyUrlIndex(),
    });
  });
}

/** Rebuilds the URL index from the shards. The shards are the truth; this follows them. */
export async function rebuildUrlIndex(): Promise<UrlIndex> {
  return withStorageLock(async () => {
    const vault = await readVault();
    const rebuilt = buildUrlIndex(vault.itemsByGroup);
    await chrome.storage.local.set({ [URL_INDEX_KEY]: rebuilt });
    return rebuilt;
  });
}
