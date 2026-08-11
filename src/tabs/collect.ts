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
}

export interface NativeGroupInfo {
  title: string;
  color: GroupColor;
}

export type CaptureScope = 'window' | 'all-windows' | 'current-tab' | 'highlighted';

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
  };
}

export async function collectTabs(scope: CaptureScope): Promise<TabDraft[]> {
  const query: chrome.tabs.QueryInfo =
    scope === 'all-windows'
      ? {}
      : scope === 'current-tab'
        ? { active: true, currentWindow: true }
        : scope === 'highlighted'
          ? { highlighted: true, currentWindow: true }
          : { currentWindow: true };

  const tabs = await chrome.tabs.query(query);
  return tabs.map(toDraft).filter((draft): draft is TabDraft => draft !== null);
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

export function draftsToItems(drafts: TabDraft[], now = Date.now()): Item[] {
  return drafts.map((draft) => ({
    id: newId(),
    url: draft.url,
    title: draft.title,
    addedAt: now,
    tags: [],
    source: 'tab' as const,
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
