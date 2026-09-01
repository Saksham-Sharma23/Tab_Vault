import { newId, type Item, type GroupColor, type Settings } from '@/storage/schema';
import { isGroupColor } from '@/storage/schema';
import { isInternalUrl } from './dedupe';

/** A tab as captured, before it becomes a stored Item. Carries what actions need. */
export interface TabDraft {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  pinned: boolean;
  active: boolean;
  /** Native tab-group id, or -1 when the tab is ungrouped. */
  nativeGroupId: number;
  /** Position within its window, so a restore can rebuild the arrangement. */
  index: number;
  /** Chrome's own favicon URL for the tab, when it has one. */
  favIconUrl?: string;
}

export interface NativeGroupInfo {
  title: string;
  color: GroupColor;
}

export type CaptureScope =
  | 'window'
  | 'all-windows'
  | 'current-tab'
  | 'highlighted'
  /** Every tab in one native Chrome tab group. Needs `nativeGroupId`. */
  | 'group'
  /** An explicit set of tabs, as handed over by the tab-strip context menu. */
  | 'tabs';

export interface CollectOptions {
  nativeGroupId?: number;
  tabIds?: number[];
}

function toDraft(tab: chrome.tabs.Tab): TabDraft | null {
  if (tab.id === undefined || tab.windowId === undefined || !tab.url) return null;
  return {
    tabId: tab.id,
    windowId: tab.windowId,
    url: tab.url,
    // A tab that never finished loading has no title; the URL is a better label
    // than an empty string.
    title: tab.title?.trim() || tab.url,
    pinned: tab.pinned === true,
    active: tab.active === true,
    nativeGroupId: tab.groupId ?? -1,
    index: typeof tab.index === 'number' ? tab.index : 0,
    ...(tab.favIconUrl && { favIconUrl: tab.favIconUrl }),
  };
}

/**
 * Raised when a scope arrives without the argument it requires.
 *
 * This is deliberately a hard failure. `scope: 'group'` used to fall back to
 * `TAB_GROUP_ID_NONE` when `nativeGroupId` was missing — and since that constant is -1,
 * which Chrome reads as "not in any group", the query then matched EVERY UNGROUPED TAB IN
 * EVERY WINDOW. Paired with `action: 'close'`, a single malformed request would close the
 * user's entire browser. A missing group id must never mean "everything".
 */
export class InvalidScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidScopeError';
  }
}

function queryFor(scope: CaptureScope, options: CollectOptions): chrome.tabs.QueryInfo {
  switch (scope) {
    case 'all-windows':
      return {};
    case 'current-tab':
      return { active: true, currentWindow: true };
    case 'highlighted':
      return { highlighted: true, currentWindow: true };
    case 'group': {
      const groupId = options.nativeGroupId;
      if (groupId === undefined || !Number.isInteger(groupId) || groupId < 0) {
        throw new InvalidScopeError('No tab group was specified.');
      }
      // Chrome scopes group ids per profile, not per window, so this needs no windowId.
      return { groupId };
    }
    case 'tabs':
      if (!options.tabIds || options.tabIds.length === 0) {
        throw new InvalidScopeError('No tabs were specified.');
      }
      // No query filters by id, so this pulls everything and narrows below.
      return {};
    case 'window':
      return { currentWindow: true };
  }
}

export async function collectTabs(
  scope: CaptureScope,
  options: CollectOptions = {},
): Promise<TabDraft[]> {
  const tabs = await chrome.tabs.query(queryFor(scope, options));
  const drafts = tabs.map(toDraft).filter((draft): draft is TabDraft => draft !== null);

  if (scope === 'tabs') {
    const wanted = new Set(options.tabIds ?? []);
    // Preserve the caller's order: the context menu hands tabs over left-to-right,
    // and a saved group should read the way the tab strip did.
    const byId = new Map(drafts.map((draft) => [draft.tabId, draft]));
    return (options.tabIds ?? [])
      .map((id) => byId.get(id))
      .filter((draft): draft is TabDraft => draft !== undefined && wanted.has(draft.tabId));
  }

  return drafts;
}

/**
 * Applies the user's capture filters.
 *
 * Pure so the rules can be tested without a browser: these decide which of the user's
 * tabs get left behind, which is exactly the kind of thing that should not be
 * discovered by hand at 40 tabs.
 */
export function filterDrafts(drafts: TabDraft[], settings: Settings): TabDraft[] {
  return drafts.filter((draft) => {
    if (settings.skipInternal && isInternalUrl(draft.url)) return false;
    if (settings.skipPinned && draft.pinned) return false;
    return true;
  });
}

/**
 * Turns captured tabs into stored items.
 *
 * `windowRef` is a per-capture label rather than the raw Chrome window id: window ids are
 * reused across sessions, so storing one would make a restore months later claim a
 * relationship to whatever window happens to hold that id now. What matters is only which
 * saved tabs shared a window with each other.
 */
export function draftsToItems(drafts: TabDraft[], now = Date.now()): Item[] {
  const windowRefs = new Map<number, string>();
  for (const draft of drafts) {
    if (!windowRefs.has(draft.windowId)) windowRefs.set(draft.windowId, `w${windowRefs.size + 1}`);
  }

  return drafts.map((draft) => ({
    id: newId(),
    url: draft.url,
    title: draft.title,
    addedAt: now,
    tags: [],
    source: 'tab' as const,
    // Only recorded when the capture spans more than one window; a single-window save has
    // nothing to rebuild.
    ...(windowRefs.size > 1 && { windowRef: windowRefs.get(draft.windowId)! }),
    tabIndex: draft.index,
  }));
}

/** Reads the native tab groups these drafts belong to, so a save can inherit the name. */
export async function readNativeGroups(
  drafts: TabDraft[],
): Promise<Map<number, NativeGroupInfo>> {
  const ids = [...new Set(drafts.map((d) => d.nativeGroupId))].filter((id) => id >= 0);
  const found = new Map<number, NativeGroupInfo>();

  await Promise.all(
    ids.map(async (id) => {
      try {
        const group = await chrome.tabGroups.get(id);
        found.set(id, {
          title: group.title?.trim() ?? '',
          color: isGroupColor(group.color) ? group.color : 'grey',
        });
      } catch {
        // The group can vanish between the tab query and this read. Not worth failing
        // a capture over — the save just falls back to a generated name.
      }
    }),
  );

  return found;
}

function formatStamp(now: number): string {
  return new Date(now).toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Names a captured group.
 *
 * When every tab came from one native Chrome group, that group's own title is the
 * name the user already chose — reuse it. Otherwise fall back to a timestamp, which
 * is at least unambiguous when a dozen sessions pile up.
 */
export function suggestGroupName(
  drafts: TabDraft[],
  nativeGroups: Map<number, NativeGroupInfo>,
  now = Date.now(),
): string {
  const groupIds = new Set(drafts.map((d) => d.nativeGroupId));
  if (groupIds.size === 1) {
    const only = [...groupIds][0]!;
    const title = nativeGroups.get(only)?.title;
    if (title) return title;
  }

  if (drafts.length === 1) {
    const draft = drafts[0]!;
    return draft.title.length > 60 ? `${draft.title.slice(0, 57)}…` : draft.title;
  }

  return `${drafts.length} tabs · ${formatStamp(now)}`;
}

export function suggestGroupColor(
  drafts: TabDraft[],
  nativeGroups: Map<number, NativeGroupInfo>,
): GroupColor {
  const groupIds = new Set(drafts.map((d) => d.nativeGroupId));
  if (groupIds.size === 1) {
    const only = [...groupIds][0]!;
    return nativeGroups.get(only)?.color ?? 'grey';
  }
  return 'grey';
}

/** How many tabs are open right now, for the popup summary and the action badge. */
export async function countOpenTabs(): Promise<number> {
  return (await chrome.tabs.query({})).length;
}
