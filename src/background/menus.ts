import { appendItems, readIndex, readManyGroupItems } from '@/storage/repo';
import { ensureInbox, findInbox } from '@/storage/inbox';
import { newId, type Item, type SaveAction } from '@/storage/schema';
import { normalizeUrl } from '@/tabs/dedupe';

const IDS = {
  root: 'tv-root',
  tabClose: 'tv-tab-close',
  tabKeep: 'tv-tab-keep',
  groupClose: 'tv-group-close',
  groupKeep: 'tv-group-keep',
  savePage: 'tv-save-page',
  saveLink: 'tv-save-link',
} as const;

/**
 * Chrome uses -1 for "this tab is not in a group".
 *
 * Read from the API when it exists but hard-coded as a fallback: this module is imported
 * by pure unit tests that run in Node with no `chrome` global, and the value is fixed by
 * the platform.
 */
export const TAB_GROUP_ID_NONE =
  typeof chrome !== 'undefined' && chrome.tabGroups?.TAB_GROUP_ID_NONE !== undefined
    ? chrome.tabGroups.TAB_GROUP_ID_NONE
    : -1;

export type MenuAction =
  | 'save-tab-close'
  | 'save-tab-keep'
  | 'save-group-close'
  | 'save-group-keep'
  | 'save-page'
  | 'save-link';

export function menuActionFor(menuItemId: string | number): MenuAction | null {
  switch (menuItemId) {
    case IDS.tabClose:
      return 'save-tab-close';
    case IDS.tabKeep:
      return 'save-tab-keep';
    case IDS.groupClose:
      return 'save-group-close';
    case IDS.groupKeep:
      return 'save-group-keep';
    case IDS.savePage:
      return 'save-page';
    case IDS.saveLink:
      return 'save-link';
    default:
      return null;
  }
}

export interface ClickedTab {
  tabId: number;
  windowId: number;
  groupId: number;
}

/**
 * What a menu click resolves to.
 *
 * `scope` and its argument travel together as a discriminated union rather than as a loose
 * scope plus an optional options bag, so it is not possible to hand `capture()` a group
 * scope with no group id — a combination that used to mean "every ungrouped tab".
 */
export type MenuScope =
  | { scope: 'group'; nativeGroupId: number }
  | { scope: 'tabs'; tabIds: number[] };

export interface MenuTarget {
  target: MenuScope;
  saveAction: SaveAction;
  /** True when a group action landed on a tab that is not in a group. */
  fellBackToTab: boolean;
}

/**
 * Works out what a tab-strip menu click should capture.
 *
 * Pure, because this is the part with actual rules in it:
 *
 *  - A group action on an ungrouped tab saves just that tab. Refusing, or silently
 *    saving nothing, are both worse answers than doing the obvious thing.
 *  - A tab action honours a multi-tab selection, but only when the clicked tab is part
 *    of it — right-clicking outside a selection targets the tab under the cursor, which
 *    is how the rest of the tab strip behaves.
 *  - The action comes from the menu item, never from the configured default. The label
 *    already promised what would happen.
 */
export function resolveTabMenuTarget(
  action: MenuAction,
  clicked: ClickedTab,
  highlighted: readonly { tabId: number }[],
): MenuTarget {
  const wantsGroup = action === 'save-group-close' || action === 'save-group-keep';
  const saveAction: SaveAction =
    action === 'save-tab-close' || action === 'save-group-close' ? 'close' : 'keep';

  if (wantsGroup) {
    if (clicked.groupId !== TAB_GROUP_ID_NONE) {
      return {
        target: { scope: 'group', nativeGroupId: clicked.groupId },
        saveAction,
        fellBackToTab: false,
      };
    }
    return {
      target: { scope: 'tabs', tabIds: [clicked.tabId] },
      saveAction,
      fellBackToTab: true,
    };
  }

  const ids = highlighted.map((tab) => tab.tabId);
  const useSelection = ids.length > 1 && ids.includes(clicked.tabId);

  return {
    target: { scope: 'tabs', tabIds: useSelection ? ids : [clicked.tabId] },
    saveAction,
    fellBackToTab: false,
  };
}

/**
 * `contexts: ['tab']` puts items in the tab-strip right-click menu. Chrome has supported
 * it since 150, but @types/chrome 0.0.287 predates the addition, so the union needs
 * widening here — the value itself is a documented ContextType in the live API.
 *
 * There is no equivalent for tab *group* headers: Chrome exposes no `tab_group` context,
 * which is why saving a group is reached by right-clicking a tab inside it.
 */
const TAB_CONTEXT = 'tab' as chrome.contextMenus.ContextType;

export function registerMenus(): void {
  chrome.contextMenus.removeAll(() => {
    // Tab-strip menu, grouped under one parent so it stays a single row in Chrome's menu.
    chrome.contextMenus.create(
      { id: IDS.root, title: 'Tab Vault', contexts: [TAB_CONTEXT] },
      () => {
        // A pre-150 Chrome rejects the unknown context here. Swallow it and carry on with
        // the page and link items rather than letting the whole worker fail on install.
        if (chrome.runtime.lastError) return;

        const child = (id: string, title: string) =>
          chrome.contextMenus.create(
            { id, parentId: IDS.root, title, contexts: [TAB_CONTEXT] },
            () => void chrome.runtime.lastError,
          );

        child(IDS.tabClose, 'Save tab && close');
        child(IDS.tabKeep, 'Save tab, keep open');
        child(IDS.groupClose, 'Save group && close');
        child(IDS.groupKeep, 'Save group, keep open');
      },
    );

    chrome.contextMenus.create({
      id: IDS.savePage,
      title: 'Save this tab to Tab Vault',
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: IDS.saveLink,
      title: 'Save this link to Tab Vault',
      contexts: ['link'],
    });
  });
}

/**
 * Files a single link into the Inbox group, creating it on first use.
 *
 * Kept separate from `capture()` because there is nothing to close here and no group to
 * name — a right-click on a link should be one quiet append, not a session.
 */
export async function saveSingleLink(url: string, title: string): Promise<'saved' | 'duplicate'> {
  const index = await readIndex();
  const shards = await readManyGroupItems(index.groups.map((g) => g.id));

  const key = normalizeUrl(url);
  for (const items of shards.values()) {
    if (items.some((item) => normalizeUrl(item.url) === key)) return 'duplicate';
  }

  const item: Item = {
    id: newId(),
    url,
    title: title.trim() || url,
    addedAt: Date.now(),
    tags: [],
    source: 'manual',
  };

  // Same destination as a single-tab save, via the same helper — the two paths express the
  // same intent and used to disagree about where it should land.
  const inbox = findInbox(index.groups);
  if (inbox) {
    await appendItems(inbox.id, [item]);
  } else {
    await ensureInbox([item]);
  }
  return 'saved';
}
