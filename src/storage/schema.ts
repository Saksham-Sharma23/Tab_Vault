export const SCHEMA_VERSION = 1;

/** What happens to the real Chrome tabs once a capture has been written. */
export type SaveAction = 'close' | 'suspend' | 'keep';

/** Where a group came from. Purely informational, but it drives labels and icons. */
export type GroupKind = 'session' | 'manual' | 'imported';

export type ItemSource = 'tab' | 'bookmark' | 'manual';

export type ThemePref = 'system' | 'light' | 'dark';

/**
 * Chrome's own tab-group palette. Stored verbatim so restoring a group can hand the
 * colour straight back to chrome.tabGroups.update without a lookup table.
 */
export const GROUP_COLORS = [
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
] as const;

export type GroupColor = (typeof GROUP_COLORS)[number];

export interface Item {
  id: string;
  url: string;
  title: string;
  addedAt: number;
  /** Set whenever the item is opened, so stale-link review has something to read. */
  lastOpenedAt?: number;
  tags: string[];
  note?: string;
  source: ItemSource;
}

export interface GroupMeta {
  id: string;
  name: string;
  color: GroupColor;
  kind: GroupKind;
  createdAt: number;
  updatedAt: number;
  /**
   * Denormalised so the group list renders without loading every shard.
   * `writeGroupItems` in repo.ts is the only writer; nothing else may set it.
   */
  count: number;
  collapsed: boolean;
  /** Blocks delete and restore-then-remove. A seatbelt for groups that matter. */
  locked: boolean;
  /** Display order, ascending. Gaps are fine; only the relative order is read. */
  order: number;
}

export interface Settings {
  defaultSaveAction: SaveAction;
  /** Pinned tabs are usually the ones you deliberately keep. Skip them by default. */
  skipPinned: boolean;
  /** Drop chrome://, about:, edge:// and the extension's own pages. */
  skipInternal: boolean;
  dedupeOnSave: boolean;
  confirmBeforeClose: boolean;
  restoreAsNativeGroup: boolean;
  /**
   * Open restored tabs discarded. Without this, restoring a 40-tab session recreates
   * the exact memory spike this extension exists to avoid.
   */
  restoreLazily: boolean;
  theme: ThemePref;
}

export interface VaultIndex {
  version: number;
  settings: Settings;
  groups: GroupMeta[];
}

/** A group removed by the user, kept whole so restoring it is a single move. */
export interface TrashedGroup {
  deletedAt: number;
  meta: GroupMeta;
  items: Item[];
}

/** Items removed from a surviving group, remembered with their origin. */
export interface TrashedItem {
  deletedAt: number;
  groupId: string;
  groupName: string;
  item: Item;
}

export interface Trash {
  groups: TrashedGroup[];
  items: TrashedItem[];
}

/** How long deleted things stay recoverable. */
export const TRASH_TTL_DAYS = 30;
export const TRASH_TTL_MS = TRASH_TTL_DAYS * 86_400_000;

export function defaultSettings(): Settings {
  return {
    defaultSaveAction: 'close',
    skipPinned: true,
    skipInternal: true,
    dedupeOnSave: true,
    confirmBeforeClose: false,
    restoreAsNativeGroup: true,
    restoreLazily: true,
    theme: 'system',
  };
}

export function defaultIndex(): VaultIndex {
  return { version: SCHEMA_VERSION, settings: defaultSettings(), groups: [] };
}

export function emptyTrash(): Trash {
  return { groups: [], items: [] };
}

/**
 * Brings any stored index blob up to SCHEMA_VERSION.
 *
 * Contract, inherited from the sibling Tracker project: junk in, valid default out.
 * This never throws and never discards data the user accumulated — a corrupt settings
 * object costs the user their preferences, never their links. v1 needs only a single
 * normalising merge, but the shape is ready for a version-branched chain the first
 * time a future version has to actually reshape stored data.
 */
export function migrateIndex(raw: unknown): VaultIndex {
  if (!raw || typeof raw !== 'object') return defaultIndex();

  const stored = raw as Partial<VaultIndex>;
  const groups = Array.isArray(stored.groups)
    ? stored.groups.map(sanitizeGroup).filter((g): g is GroupMeta => g !== null)
    : [];

  // Two groups sharing an id would make every shard read ambiguous, so the later
  // duplicate is dropped rather than silently shadowing the first.
  const seen = new Set<string>();
  const unique = groups.filter((g) => (seen.has(g.id) ? false : (seen.add(g.id), true)));

  return {
    version: SCHEMA_VERSION,
    settings: sanitizeSettings(stored.settings),
    groups: unique.sort((a, b) => a.order - b.order),
  };
}

export function migrateTrash(raw: unknown): Trash {
  if (!raw || typeof raw !== 'object') return emptyTrash();
  const stored = raw as Partial<Trash>;

  const groups = (Array.isArray(stored.groups) ? stored.groups : [])
    .map((entry) => {
      const meta = sanitizeGroup((entry as TrashedGroup)?.meta);
      if (!meta) return null;
      return {
        deletedAt: finiteOr((entry as TrashedGroup).deletedAt, 0),
        meta,
        items: sanitizeItems((entry as TrashedGroup).items),
      } satisfies TrashedGroup;
    })
    .filter((entry): entry is TrashedGroup => entry !== null);

  const items = (Array.isArray(stored.items) ? stored.items : [])
    .map((entry) => {
      const item = sanitizeItem((entry as TrashedItem)?.item);
      if (!item) return null;
      return {
        deletedAt: finiteOr((entry as TrashedItem).deletedAt, 0),
        groupId: stringOr((entry as TrashedItem).groupId, ''),
        groupName: stringOr((entry as TrashedItem).groupName, 'Deleted group'),
        item,
      } satisfies TrashedItem;
    })
    .filter((entry): entry is TrashedItem => entry !== null);

  return { groups, items };
}

/** Shards are plain arrays; anything unreadable in one is dropped, not fatal. */
export function sanitizeItems(raw: unknown): Item[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(sanitizeItem).filter((item): item is Item => item !== null);
}

function sanitizeItem(raw: unknown): Item | null {
  if (!raw || typeof raw !== 'object') return null;
  const stored = raw as Partial<Item>;
  // A saved link with no URL is not a link. This is the one field worth rejecting on.
  if (typeof stored.url !== 'string' || !stored.url) return null;

  return {
    id: stringOr(stored.id, newId()),
    url: stored.url,
    title: stringOr(stored.title, stored.url),
    addedAt: finiteOr(stored.addedAt, 0),
    ...(Number.isFinite(stored.lastOpenedAt) && { lastOpenedAt: stored.lastOpenedAt as number }),
    tags: sanitizeTags(stored.tags),
    ...(typeof stored.note === 'string' && stored.note ? { note: stored.note } : {}),
    source: isItemSource(stored.source) ? stored.source : 'manual',
  };
}

function sanitizeGroup(raw: unknown): GroupMeta | null {
  if (!raw || typeof raw !== 'object') return null;
  const stored = raw as Partial<GroupMeta>;
  if (typeof stored.id !== 'string' || !stored.id) return null;

  return {
    id: stored.id,
    name: stringOr(stored.name, 'Untitled group'),
    color: isGroupColor(stored.color) ? stored.color : 'grey',
    kind: isGroupKind(stored.kind) ? stored.kind : 'manual',
    createdAt: finiteOr(stored.createdAt, 0),
    updatedAt: finiteOr(stored.updatedAt, 0),
    count: Math.max(0, Math.round(finiteOr(stored.count, 0))),
    collapsed: stored.collapsed === true,
    locked: stored.locked === true,
    order: finiteOr(stored.order, 0),
  };
}

function sanitizeSettings(raw: unknown): Settings {
  const base = defaultSettings();
  if (!raw || typeof raw !== 'object') return base;
  const stored = raw as Partial<Settings>;

  return {
    defaultSaveAction: isSaveAction(stored.defaultSaveAction)
      ? stored.defaultSaveAction
      : base.defaultSaveAction,
    skipPinned: boolOr(stored.skipPinned, base.skipPinned),
    skipInternal: boolOr(stored.skipInternal, base.skipInternal),
    dedupeOnSave: boolOr(stored.dedupeOnSave, base.dedupeOnSave),
    confirmBeforeClose: boolOr(stored.confirmBeforeClose, base.confirmBeforeClose),
    restoreAsNativeGroup: boolOr(stored.restoreAsNativeGroup, base.restoreAsNativeGroup),
    restoreLazily: boolOr(stored.restoreLazily, base.restoreLazily),
    theme: isThemePref(stored.theme) ? stored.theme : base.theme,
  };
}

/** Lowercased, trimmed, de-duplicated, capped. Tags are a filing aid, not free text. */
export function sanitizeTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const tags = raw
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(tags)].slice(0, 24);
}

export function isSaveAction(value: unknown): value is SaveAction {
  return value === 'close' || value === 'suspend' || value === 'keep';
}

export function isThemePref(value: unknown): value is ThemePref {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function isGroupColor(value: unknown): value is GroupColor {
  return typeof value === 'string' && (GROUP_COLORS as readonly string[]).includes(value);
}

function isGroupKind(value: unknown): value is GroupKind {
  return value === 'session' || value === 'manual' || value === 'imported';
}

function isItemSource(value: unknown): value is ItemSource {
  return value === 'tab' || value === 'bookmark' || value === 'manual';
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value ? value : fallback;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function boolOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/**
 * crypto.randomUUID is available in the service worker, extension pages and Node 22,
 * so every context that can reach this module can call it.
 */
export function newId(): string {
  return crypto.randomUUID();
}
