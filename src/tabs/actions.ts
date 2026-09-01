import type { SaveAction } from '@/storage/schema';
import type { TabDraft } from './collect';

/**
 * What happens to real tabs once a capture has been written and verified.
 *
 * Restoring lives in `./restore.ts`, not here. It was moved out when the discard-before-
 * commit bug was fixed, because "close these tabs" and "bring these tabs back" have opposite
 * failure modes and deserve to be read separately.
 */

export interface ActionOutcome {
  action: SaveAction;
  closed: number;
  suspended: number;
  /**
   * Tabs Chrome would not discard. Reported rather than swallowed so the popup can say
   * "40 suspended, 1 left active" instead of quietly under-delivering.
   */
  skipped: number;
}

/**
 * Groups tab ids by window and works out which windows would be emptied.
 *
 * Closing every tab in a window closes the window itself, losing its size and position. Pure
 * so the arithmetic is testable without a browser.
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

/**
 * Closes the given tabs, keeping any window they would empty alive.
 *
 * The open-tab snapshot is taken immediately before the removal, not earlier: a tab closing
 * in between would make a window look survivable when it is not, and the window would be
 * destroyed along with its position.
 */
async function closeDrafts(drafts: TabDraft[]): Promise<number> {
  if (drafts.length === 0) return 0;

  const { windowsToKeepAlive } = planClose(drafts, await openTabIdsByWindow());

  // Give any window we would otherwise empty a replacement tab first, so the window keeps
  // its position.
  //
  // `active: false` matters more than it looks: a focus change closes the extension popup,
  // and the popup is where the capture summary and its Undo button live. Creating this tab
  // active meant the user lost their undo at exactly the moment they most needed it.
  const created = await Promise.allSettled(
    windowsToKeepAlive.map((windowId) => chrome.tabs.create({ windowId, active: false })),
  );

  // Only close tabs in windows we successfully kept alive. If the replacement tab could not
  // be created, leaving one real tab open is better than destroying the window.
  const rescued = new Set<number>();
  created.forEach((result, i) => {
    if (result.status === 'fulfilled') rescued.add(windowsToKeepAlive[i]!);
  });

  const doomed = new Set(windowsToKeepAlive.filter((id) => !rescued.has(id)));
  const closable = doomed.size === 0 ? drafts : keepOnePerWindow(drafts, doomed);

  const ids = closable.map((d) => d.tabId);
  if (ids.length === 0) return 0;
  await chrome.tabs.remove(ids);
  return ids.length;
}

/** Leaves a single tab open in each named window, so the window survives. */
function keepOnePerWindow(drafts: TabDraft[], windowIds: Set<number>): TabDraft[] {
  const kept = new Set<number>();
  return drafts.filter((draft) => {
    if (!windowIds.has(draft.windowId)) return true;
    if (kept.has(draft.windowId)) return true;
    kept.add(draft.windowId);
    return false;
  });
}

/**
 * Discards tabs, freeing their memory while leaving them in the tab strip.
 *
 * Chrome refuses to discard the active tab of a window, so those are skipped up front and
 * counted. Each discard is attempted independently: one refusal should not cost the user the
 * other thirty-nine.
 *
 * Unlike the restore path, these tabs are already loaded and committed, so discarding them
 * is safe — there is a navigation entry to come back to.
 */
async function suspendDrafts(drafts: TabDraft[]): Promise<{ suspended: number; skipped: number }> {
  let suspended = 0;
  let skipped = 0;

  const results = await Promise.allSettled(
    drafts.map(async (draft) => {
      if (draft.active) throw new Error('active');
      await chrome.tabs.discard(draft.tabId);
    }),
  );

  for (const result of results) {
    if (result.status === 'fulfilled') suspended += 1;
    else skipped += 1;
  }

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

export { restoreItems, restoreOptionsFor, restoreUrls } from './restore';
export type { RestoreOptions, RestoreReport, RestoreFailure } from './restore';
