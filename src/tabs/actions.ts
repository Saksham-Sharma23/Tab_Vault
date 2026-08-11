import type { GroupColor, Item, SaveAction, Settings } from '@/storage/schema';
import type { TabDraft } from './collect';

export interface ActionOutcome {
  action: SaveAction;
  closed: number;
  suspended: number;
  /**
   * Tabs Chrome would not discard. Reported rather than swallowed so the popup can
   * say "40 suspended, 1 left active" instead of quietly under-delivering.
   */
  skipped: number;
}

/**
 * Groups tab ids by window and works out which windows would be emptied.
 *
 * Closing every tab in a window closes the window itself, losing its size and
 * position. Pure so the arithmetic is testable without a browser.
 */
export function planClose(
  drafts: TabDraft[],
  openTabIdsByWindow: Map<number, number[]>,
): { tabIds: number[]; windowsToKeepAlive: number[] } {
  const closingByWindow = new Map<number, Set<number>>();
  for (const draft of drafts) {
    const set = closingByWindow.get(draft.windowId) ?? new Set<number>();
    set.add(draft.tabId);
    closingByWindow.set(draft.windowId, set);
  }

  const windowsToKeepAlive: number[] = [];
  for (const [windowId, closing] of closingByWindow) {
    const open = openTabIdsByWindow.get(windowId) ?? [];
    if (open.length > 0 && open.every((id) => closing.has(id))) {
      windowsToKeepAlive.push(windowId);
    }
  }

  return { tabIds: drafts.map((d) => d.tabId), windowsToKeepAlive };
}

async function openTabIdsByWindow(): Promise<Map<number, number[]>> {
  const tabs = await chrome.tabs.query({});
  const byWindow = new Map<number, number[]>();
  for (const tab of tabs) {
    if (tab.id === undefined || tab.windowId === undefined) continue;
    const list = byWindow.get(tab.windowId) ?? [];
    list.push(tab.id);
    byWindow.set(tab.windowId, list);
  }
  return byWindow;
}

async function closeDrafts(drafts: TabDraft[]): Promise<number> {
  if (drafts.length === 0) return 0;

  const { tabIds, windowsToKeepAlive } = planClose(drafts, await openTabIdsByWindow());

  // Give any window we would otherwise empty a replacement tab first, so the window
  // keeps its position and the popup that triggered this does not die with it.
  await Promise.all(
    windowsToKeepAlive.map(async (windowId) => {
      try {
        await chrome.tabs.create({ windowId, active: true });
      } catch {
        // If the window is already gone there is nothing to preserve.
      }
    }),
  );

  await chrome.tabs.remove(tabIds);
  return tabIds.length;
}

/**
 * Discards tabs, freeing their memory while leaving them in the tab strip.
 *
 * Chrome refuses to discard the active tab of a window, so those are skipped up front
 * and counted. Each discard is attempted independently: one refusal should not cost
 * the user the other thirty-nine.
 */
async function suspendDrafts(drafts: TabDraft[]): Promise<{ suspended: number; skipped: number }> {
  let suspended = 0;
  let skipped = 0;

  await Promise.all(
    drafts.map(async (draft) => {
      if (draft.active) {
        skipped += 1;
        return;
      }
      try {
        await chrome.tabs.discard(draft.tabId);
        suspended += 1;
      } catch {
        skipped += 1;
      }
    }),
  );

  return { suspended, skipped };
}

export async function applySaveAction(
  action: SaveAction,
  drafts: TabDraft[],
): Promise<ActionOutcome> {
  switch (action) {
    case 'close':
      return { action, closed: await closeDrafts(drafts), suspended: 0, skipped: 0 };
    case 'suspend': {
      const { suspended, skipped } = await suspendDrafts(drafts);
      return { action, closed: 0, suspended, skipped };
    }
    case 'keep':
      return { action, closed: 0, suspended: 0, skipped: 0 };
  }
}

export interface RestoreOptions {
  /** Open into a brand new window instead of the current one. */
  newWindow?: boolean;
  /** Recreate the saved group as a native Chrome tab group. */
  asGroup?: { title: string; color: GroupColor } | null;
  /** Open tabs discarded so a big session costs almost no memory until clicked. */
  lazy: boolean;
}

/**
 * Reopens saved links.
 *
 * The ordering matters. Tabs are created, then grouped, and only then discarded:
 * chrome.tabs.discard may hand back a different tab id, so grouping has to happen
 * while the ids from create are still valid.
 */
export async function restoreItems(items: Item[], options: RestoreOptions): Promise<number> {
  if (items.length === 0) return 0;

  let windowId: number | undefined;
  if (options.newWindow) {
    const created = await chrome.windows.create({ url: items[0]!.url, focused: true });
    windowId = created?.id;
    items = items.slice(1);
  }

  const tabIds: number[] = [];
  for (const [i, item] of items.entries()) {
    try {
      const tab = await chrome.tabs.create({
        url: item.url,
        // Only the very first tab of a plain restore takes focus; the rest load quietly.
        active: !options.lazy && i === 0 && !options.newWindow,
        ...(windowId !== undefined && { windowId }),
      });
      if (tab.id !== undefined) tabIds.push(tab.id);
    } catch {
      // A malformed stored URL should not abort the rest of the restore.
    }
  }

  if (options.asGroup && tabIds.length > 0) {
    try {
      const groupId = await chrome.tabs.group({
        tabIds,
        ...(windowId !== undefined && { createProperties: { windowId } }),
      });
      await chrome.tabGroups.update(groupId, {
        title: options.asGroup.title,
        color: options.asGroup.color,
      });
    } catch {
      // Grouping is a nicety; the links are already open, which is the point.
    }
  }

  if (options.lazy) {
    // Discard last, once grouping no longer depends on these ids. Without this a
    // 40-tab restore recreates the exact memory spike this extension exists to avoid.
    await Promise.all(
      tabIds.map(async (tabId) => {
        try {
          await chrome.tabs.discard(tabId);
        } catch {
          // Active or already-discarded tabs simply stay as they are.
        }
      }),
    );
  }

  return tabIds.length + (options.newWindow ? 1 : 0);
}

export function restoreOptionsFor(
  settings: Settings,
  group: { name: string; color: GroupColor },
  newWindow: boolean,
): RestoreOptions {
  return {
    newWindow,
    lazy: settings.restoreLazily,
    asGroup: settings.restoreAsNativeGroup ? { title: group.name, color: group.color } : null,
  };
}

/** Reopens the tabs an undone capture had closed, at their original URLs. */
export async function reopenUrls(urls: string[]): Promise<void> {
  for (const url of urls) {
    try {
      await chrome.tabs.create({ url, active: false });
    } catch {
      // Nothing useful to do per-URL; the link is still safe in the vault.
    }
  }
}
