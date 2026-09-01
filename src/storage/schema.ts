export const SCHEMA_VERSION = 2;

/** What happens to the real Chrome tabs once a capture has been written. */
export type SaveAction = 'close' | 'suspend' | 'keep';

/**
 * How a restored tab is brought back.
 *
 *  - `parked`   Tabs open on an extension page holding the real URL, and navigate to it on
 *               first activation. Costs almost nothing until clicked, and the URL survives a
 *               browser restart because it lives in the parked page's own history.
 *  - `discard`  Real URLs in the address bar, discarded from memory once they have committed.
 *               Never before: discarding a tab whose navigation has not committed leaves it
 *               blank and unable to load, which is how a restore used to destroy a session.
 *  - `eager`    Ordinary tabs, loaded immediately.
 */
export type RestoreMode = 'parked' | 'discard' | 'eager';

/**
 * How widely a save looks for an existing copy of a link.
 *
 * `vault` is convenient and dangerous in equal measure: it means a tab can be skipped
 * because a match sits in an unrelated group, which is fine on its own but was catastrophic
 * when combined with closing the tab anyway. `group` is the default because a link genuinely
 * belonging to two projects is normal.
 */
export type DedupeScope = 'group' | 'vault';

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
  /**
   * A 16px icon, inlined as a data URI.
   *
   * chrome://<id>/_favicon/ is the primary source and costs nothing, but it returns blank for
   * any site not in Chrome's own cache — which, for a link saved months ago and never
   * reopened, is most of them. ~200 bytes each is a fair price for a list that still looks
   * like something.
   */
  favIconDataUri?: string;
  /**
   * Which window this tab came from, and where in it.
   *
   * Stable only within one capture. Together they let a restore rebuild the arrangement the
   * user actually had, rather than one flat pile in whatever order the shard happened to be
   * written.
   */
  windowRef?: string;
  tabIndex?: number;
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
  /** How far a dedupe check looks. See DedupeScope. */
  dedupeScope: DedupeScope;
  confirmBeforeClose: boolean;
  restoreAsNativeGroup: boolean;
  /**
   * How restored tabs come back. Replaces the old `restoreLazily` boolean, which could only
   * express "discard immediately" — the setting that produced blank, unloadable tabs.
   */
  restoreMode: RestoreMode;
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
    dedupeScope: 'group',
    confirmBeforeClose: false,
    restoreAsNativeGroup: true,
    restoreMode: 'parked',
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
    // v2 fields. All optional, so a v1 item migrates by simply not having them.
    ...(isDataUri(stored.favIconDataUri) && { favIconDataUri: stored.favIconDataUri as string }),
    ...(typeof stored.windowRef === 'string' &&
      stored.windowRef && { windowRef: stored.windowRef }),
    ...(Number.isInteger(stored.tabIndex) && { tabIndex: stored.tabIndex as number }),
  };
}

/**
 * Only a data URI is allowed through.
 *
 * The icon is rendered as an <img src>, so anything else stored here would be a way to make
 * the extension's own pages fetch a remote URL — which the whole design exists to avoid.
 */
function isDataUri(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('data:image/') && value.length < 8192;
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

/** The v1 shape of the fields that changed, for migration only. */
interface LegacySettings {
  restoreLazily?: unknown;
}

/**
 * Carries a v1 `restoreLazily` boolean onto the v2 `restoreMode` enum.
 *
 * `true` becomes `parked` rather than `discard`: the user asked for restores that do not cost
 * memory, and `parked` is the mode that actually delivers that without the blank-tab failure
 * the old implementation had. Anyone who specifically wants real discard can opt back in.
 */
function migrateRestoreMode(stored: Partial<Settings> & LegacySettings): RestoreMode {
  if (isRestoreMode(stored.restoreMode)) return stored.restoreMode;
  if (typeof stored.restoreLazily === 'boolean') {
    return stored.restoreLazily ? 'parked' : 'eager';
  }
  return defaultSettings().restoreMode;
}

function sanitizeSettings(raw: unknown): Settings {
  const base = defaultSettings();
  if (!raw || typeof raw !== 'object') return base;
  const stored = raw as Partial<Settings> & LegacySettings;

  return {
    defaultSaveAction: isSaveAction(stored.defaultSaveAction)
      ? stored.defaultSaveAction
      : base.defaultSaveAction,
    skipPinned: boolOr(stored.skipPinned, base.skipPinned),
    skipInternal: boolOr(stored.skipInternal, base.skipInternal),
    dedupeOnSave: boolOr(stored.dedupeOnSave, base.dedupeOnSave),
    dedupeScope: isDedupeScope(stored.dedupeScope) ? stored.dedupeScope : base.dedupeScope,
    confirmBeforeClose: boolOr(stored.confirmBeforeClose, base.confirmBeforeClose),
    restoreAsNativeGroup: boolOr(stored.restoreAsNativeGroup, base.restoreAsNativeGroup),
    restoreMode: migrateRestoreMode(stored),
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

export function isRestoreMode(value: unknown): value is RestoreMode {
  return value === 'parked' || value === 'discard' || value === 'eager';
}

export function isDedupeScope(value: unknown): value is DedupeScope {
  return value === 'group' || value === 'vault';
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
