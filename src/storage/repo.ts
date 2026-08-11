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

const INDEX_KEY = 'tv:index';
const TRASH_KEY = 'tv:trash';
const SHARD_PREFIX = 'tv:g:';

export function shardKey(groupId: string): string {
  return `${SHARD_PREFIX}${groupId}`;
}

/**
 * Storage is sharded: a small always-loaded index plus one key per group.
 *
 * The sibling Tracker project keeps all state under a single key, which is right for
 * five platform snapshots and wrong here — this store holds thousands of links, and a
 * single blob would mean rewriting the whole vault to toggle one tag.
 *
 * Nothing is cached in module scope. The service worker is torn down after ~30s idle,
 * and extension pages can write concurrently, so every read goes to storage.
 */
export async function readIndex(): Promise<VaultIndex> {
  const bag = await chrome.storage.local.get(INDEX_KEY);
  return migrateIndex(bag[INDEX_KEY]);
}

async function writeIndex(index: VaultIndex): Promise<void> {
  await chrome.storage.local.set({ [INDEX_KEY]: index });
}

/**
 * Read-modify-write of the index. Re-reads inside the update because the popup, the
 * dashboard and the service worker can all be writing at once; a caller holding a
 * stale copy would otherwise clobber a sibling's change.
 */
export async function updateIndex(
  mutate: (index: VaultIndex) => VaultIndex | void,
): Promise<VaultIndex> {
  const current = await readIndex();
  const next = mutate(current) ?? current;
  await writeIndex(next);
  return next;
}

export async function getSettings(): Promise<Settings> {
  return (await readIndex()).settings;
}

export async function saveSettings(partial: Partial<Settings>): Promise<VaultIndex> {
  return updateIndex((index) => {
    index.settings = { ...index.settings, ...partial };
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
 * GroupMeta.count is denormalised so the group list can render without loading every
 * shard, which makes drift between the two the obvious failure mode. Funnelling every
 * write through here — shard and count updated together — is what prevents it.
 */
export async function writeGroupItems(groupId: string, items: Item[]): Promise<void> {
  await chrome.storage.local.set({ [shardKey(groupId)]: items });
  await updateIndex((index) => {
    const group = index.groups.find((g) => g.id === groupId);
    if (!group) return;
    group.count = items.length;
    group.updatedAt = Date.now();
  });
}

export interface CreateGroupOptions {
  name: string;
  color?: GroupColor;
  kind?: GroupKind;
  collapsed?: boolean;
}

/** Creates the group and its (possibly empty) shard, returning the new metadata. */
export async function createGroup(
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

  await chrome.storage.local.set({ [shardKey(meta.id)]: items });
  await updateIndex((index) => {
    for (const group of index.groups) group.order += 1;
    index.groups.unshift(meta);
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

export async function reorderGroups(orderedIds: string[]): Promise<void> {
  await updateIndex((index) => {
    const rank = new Map(orderedIds.map((id, i) => [id, i]));
    for (const group of index.groups) {
      // Groups missing from the list keep a stable position after the ones given.
      group.order = rank.get(group.id) ?? orderedIds.length + group.order;
    }
    index.groups.sort((a, b) => a.order - b.order);
  });
}

export async function appendItems(groupId: string, incoming: Item[]): Promise<Item[]> {
  const existing = await readGroupItems(groupId);
  const merged = [...incoming, ...existing];
  await writeGroupItems(groupId, merged);
  return merged;
}

export async function updateItem(
  groupId: string,
  itemId: string,
  patch: Partial<Omit<Item, 'id'>>,
): Promise<void> {
  const items = await readGroupItems(groupId);
  const next = items.map((item) => (item.id === itemId ? { ...item, ...patch } : item));
  await writeGroupItems(groupId, next);
}

export async function moveItems(
  fromGroupId: string,
  toGroupId: string,
  itemIds: string[],
): Promise<void> {
  if (fromGroupId === toGroupId) return;
  const ids = new Set(itemIds);
  const source = await readGroupItems(fromGroupId);
  const moving = source.filter((item) => ids.has(item.id));
  if (moving.length === 0) return;

  // Write the destination first: a failure between the two writes should duplicate
  // links, never lose them.
  const target = await readGroupItems(toGroupId);
  await writeGroupItems(toGroupId, [...moving, ...target]);
  await writeGroupItems(
    fromGroupId,
    source.filter((item) => !ids.has(item.id)),
  );
}

// --- trash ---------------------------------------------------------------
// Deletion is the one operation a bug makes unrecoverable, and "I don't want to lose
// a link" is the whole reason this extension exists. Everything is soft-deleted.

export async function readTrash(): Promise<Trash> {
  const bag = await chrome.storage.local.get(TRASH_KEY);
  return migrateTrash(bag[TRASH_KEY]);
}

async function writeTrash(trash: Trash): Promise<void> {
  await chrome.storage.local.set({ [TRASH_KEY]: trash });
}

/** Moves a whole group into the trash. Locked groups are refused. */
export async function deleteGroup(groupId: string): Promise<boolean> {
  const index = await readIndex();
  const meta = index.groups.find((g) => g.id === groupId);
  if (!meta || meta.locked) return false;

  const items = await readGroupItems(groupId);
  const trash = await readTrash();
  trash.groups.unshift({ deletedAt: Date.now(), meta, items });
  await writeTrash(trash);

  await updateIndex((current) => {
    current.groups = current.groups.filter((g) => g.id !== groupId);
  });
  await chrome.storage.local.remove(shardKey(groupId));
  return true;
}

/**
 * Removes a group without leaving a trash entry.
 *
 * Reserved for undoing a capture the user just made: that group never really existed
 * from their point of view, so parking it in the trash would be clutter, not safety.
 * Every user-initiated delete goes through `deleteGroup` instead.
 */
export async function hardDeleteGroup(groupId: string): Promise<void> {
  await updateIndex((index) => {
    index.groups = index.groups.filter((g) => g.id !== groupId);
  });
  await chrome.storage.local.remove(shardKey(groupId));
}

/** Drops items outright, for the same undo path as `hardDeleteGroup`. */
export async function removeItemsSilently(groupId: string, itemIds: string[]): Promise<void> {
  const ids = new Set(itemIds);
  const items = await readGroupItems(groupId);
  await writeGroupItems(
    groupId,
    items.filter((item) => !ids.has(item.id)),
  );
}

export async function deleteItems(groupId: string, itemIds: string[]): Promise<void> {
  const ids = new Set(itemIds);
  const index = await readIndex();
  const groupName = index.groups.find((g) => g.id === groupId)?.name ?? 'Deleted group';
  const items = await readGroupItems(groupId);
  const removed = items.filter((item) => ids.has(item.id));
  if (removed.length === 0) return;

  const trash = await readTrash();
  const now = Date.now();
  trash.items.unshift(...removed.map((item) => ({ deletedAt: now, groupId, groupName, item })));
  await writeTrash(trash);

  await writeGroupItems(
    groupId,
    items.filter((item) => !ids.has(item.id)),
  );
}

export async function restoreTrashedGroup(groupId: string): Promise<GroupMeta | null> {
  const trash = await readTrash();
  const entry = trash.groups.find((g) => g.meta.id === groupId);
  if (!entry) return null;

  trash.groups = trash.groups.filter((g) => g.meta.id !== groupId);
  await writeTrash(trash);
  return createGroup(
    { name: entry.meta.name, color: entry.meta.color, kind: entry.meta.kind },
    entry.items,
  );
}

/**
 * Puts an item back where it came from, or into a new group if that group has since
 * been deleted — restoring must never fail for a reason the user cannot fix.
 */
export async function restoreTrashedItem(itemId: string): Promise<void> {
  const trash = await readTrash();
  const entry = trash.items.find((t) => t.item.id === itemId);
  if (!entry) return;

  trash.items = trash.items.filter((t) => t.item.id !== itemId);
  await writeTrash(trash);

  const index = await readIndex();
  const target = index.groups.find((g) => g.id === entry.groupId);
  if (target) {
    await appendItems(target.id, [entry.item]);
  } else {
    await createGroup({ name: entry.groupName, kind: 'manual' }, [entry.item]);
  }
}

/**
 * Drops trash older than the TTL. Returns how many entries went.
 *
 * The comparison is strictly-greater so an entry sitting at exactly the TTL boundary
 * survives one more sweep; the cost of keeping a link a moment too long is nothing,
 * and the cost of dropping one early is the failure this whole design avoids.
 */
export async function purgeTrash(now = Date.now()): Promise<number> {
  const trash = await readTrash();
  const fresh = (deletedAt: number) => now - deletedAt <= TRASH_TTL_MS;

  const groups = trash.groups.filter((g) => fresh(g.deletedAt));
  const items = trash.items.filter((i) => fresh(i.deletedAt));
  const purged = trash.groups.length - groups.length + (trash.items.length - items.length);

  if (purged > 0) await writeTrash({ groups, items });
  return purged;
}

export async function emptyTrashNow(): Promise<void> {
  await writeTrash(emptyTrash());
}

// --- whole-vault reads ---------------------------------------------------

export interface VaultSnapshot {
  index: VaultIndex;
  itemsByGroup: Map<string, Item[]>;
}

/** Loads the index and every shard. Backs the dashboard, search and export. */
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
  const index = await readIndex();
  await chrome.storage.local.remove([
    ...index.groups.map((g) => shardKey(g.id)),
    INDEX_KEY,
    TRASH_KEY,
  ]);
  await writeIndex(defaultIndex());
}
