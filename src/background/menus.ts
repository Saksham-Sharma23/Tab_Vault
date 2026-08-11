import { appendItems, createGroup, readIndex, readManyGroupItems } from '@/storage/repo';
import { newId, type Item } from '@/storage/schema';
import { normalizeUrl } from '@/tabs/dedupe';

const SAVE_TAB = 'tv-save-tab';
const SAVE_LINK = 'tv-save-link';
const SAVE_ALL = 'tv-save-all';

/** Where one-off saves land, so they do not each create their own group. */
const INBOX_NAME = 'Inbox';

export function registerMenus(): void {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: SAVE_TAB,
      title: 'Save this tab to Tab Vault',
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: SAVE_LINK,
      title: 'Save this link to Tab Vault',
      contexts: ['link'],
    });
    chrome.contextMenus.create({
      id: SAVE_ALL,
      title: 'Save all tabs in this window',
      contexts: ['page', 'action'],
    });
  });
}

/**
 * Files a single link into the Inbox group, creating it on first use.
 *
 * Kept separate from `capture()` because there is nothing to close here and no group
 * to name — a right-click save should be one quiet append, not a session.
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

  const inbox = index.groups.find((g) => g.name.toLowerCase() === INBOX_NAME.toLowerCase());
  if (inbox) {
    await appendItems(inbox.id, [item]);
  } else {
    await createGroup({ name: INBOX_NAME, color: 'blue', kind: 'manual' }, [item]);
  }
  return 'saved';
}

export type MenuAction = 'save-tab' | 'save-link' | 'save-all';

export function menuActionFor(menuItemId: string | number): MenuAction | null {
  switch (menuItemId) {
    case SAVE_TAB:
      return 'save-tab';
    case SAVE_LINK:
      return 'save-link';
    case SAVE_ALL:
      return 'save-all';
    default:
      return null;
  }
}
