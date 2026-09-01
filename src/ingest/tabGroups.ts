import type { GroupColor } from '@/storage/schema';
import { collectTabs, draftsToItems, filterDrafts, type TabDraft } from '@/tabs/collect';
import { readIndex } from '@/storage/repo';
import { isGroupColor } from '@/storage/schema';
import type { DraftGroup } from './bookmarks';

/** Structural subset of chrome.tabGroups.TabGroup, so the mapper stays testable. */
export interface NativeGroup {
  id: number;
  title: string;
  color: GroupColor;
}

/**
 * A Chrome group with no title still needs a name in the vault. Its colour is the only
 * thing the user has to recognise it by in the tab strip, so lead with that rather than
 * calling every one of them "Untitled".
 */
export function nameForNativeGroup(group: NativeGroup, tabCount: number): string {
  const title = group.title?.trim();
  if (title) return title;
  const color = group.color.charAt(0).toUpperCase() + group.color.slice(1);
  return `${color} group · ${tabCount} ${tabCount === 1 ? 'tab' : 'tabs'}`;
}

/**
 * One draft group per native tab group, preserving each group's name and colour.
 *
 * Ungrouped tabs are deliberately skipped: this importer exists to rescue the structure
 * the user already built, and the "tabs open right now" importer already covers the rest.
 * Groups whose tabs were all filtered out (internal pages, say) are dropped rather than
 * imported empty.
 */
export function tabGroupsToDrafts(
  groups: readonly NativeGroup[],
  tabs: readonly TabDraft[],
  now = Date.now(),
): DraftGroup[] {
  const byGroup = new Map<number, TabDraft[]>();
  for (const tab of tabs) {
    if (tab.nativeGroupId < 0) continue;
    const list = byGroup.get(tab.nativeGroupId) ?? [];
    list.push(tab);
    byGroup.set(tab.nativeGroupId, list);
  }

  const drafts: DraftGroup[] = [];
  for (const group of groups) {
    const members = byGroup.get(group.id);
    if (!members || members.length === 0) continue;
    drafts.push({
      name: nameForNativeGroup(group, members.length),
      color: group.color,
      items: draftsToItems(members, now),
    });
  }

  return drafts;
}

export async function readTabGroupDrafts(now = Date.now()): Promise<DraftGroup[]> {
  const index = await readIndex();
  const [groups, tabs] = await Promise.all([
    chrome.tabGroups.query({}),
    collectTabs('all-windows'),
  ]);

  const native: NativeGroup[] = groups.map((group) => ({
    id: group.id,
    title: group.title ?? '',
    color: isGroupColor(group.color) ? group.color : 'grey',
  }));

  return tabGroupsToDrafts(native, filterDrafts(tabs, index.settings), now);
}

/** Live view of the open tab groups, for the popup and side panel lists. */
export interface OpenGroup extends NativeGroup {
  tabCount: number;
  displayName: string;
}

export async function readOpenGroups(): Promise<OpenGroup[]> {
  const [groups, tabs] = await Promise.all([chrome.tabGroups.query({}), chrome.tabs.query({})]);

  const counts = new Map<number, number>();
  for (const tab of tabs) {
    if (tab.groupId === undefined || tab.groupId < 0) continue;
    counts.set(tab.groupId, (counts.get(tab.groupId) ?? 0) + 1);
  }

  return groups.map((group) => {
    const native: NativeGroup = {
      id: group.id,
      title: group.title ?? '',
      color: isGroupColor(group.color) ? group.color : 'grey',
    };
    const tabCount = counts.get(group.id) ?? 0;
    return { ...native, tabCount, displayName: nameForNativeGroup(native, tabCount) };
  });
}
