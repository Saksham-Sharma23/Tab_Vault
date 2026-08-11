import {
  purgeTrash,
  readGroupItems,
  readIndex,
  updateItem,
} from '@/storage/repo';
import { restoreItems, restoreOptionsFor } from '@/tabs/actions';
import { countOpenTabs } from '@/tabs/collect';
import { readBookmarkGroups } from '@/ingest/bookmarks';
import { planImport, readOpenWindowGroups, runImport } from '@/ingest/session';
import { updateBadge } from './badge';
import { capture, NothingToCaptureError, undoCapture } from './capture';
import { menuActionFor, registerMenus, saveSingleLink } from './menus';
import { invalidateSearchCache, registerOmnibox } from './omnibox';
import type { ImportSource, Message, Response } from './messages';

const DASHBOARD_PATH = 'src/ui/dashboard/index.html';

function dashboardUrl(hash = ''): string {
  return chrome.runtime.getURL(DASHBOARD_PATH + hash);
}

/** Focuses an already-open dashboard instead of stacking duplicates of it. */
async function openDashboard(hash = ''): Promise<void> {
  const url = dashboardUrl();
  const existing = await chrome.tabs.query({ url: `${url}*` });
  const tab = existing[0];

  if (tab?.id !== undefined) {
    await chrome.tabs.update(tab.id, { active: true, ...(hash && { url: url + hash }) });
    if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
    return;
  }

  await chrome.tabs.create({ url: url + hash });
}

// The action opens the popup, so action.onClicked never fires and the side panel needs
// its own gesture — the keyboard command below, or the button inside the popup.
chrome.runtime.onInstalled.addListener(async (details) => {
  registerMenus();
  await updateBadge();
  if (details.reason === 'install') {
    // A vault that starts empty looks broken. Send new users to the import screen.
    await openDashboard('#welcome');
  }
});

chrome.runtime.onStartup.addListener(() => {
  registerMenus();
  void updateBadge();
  // Cheap, and the only reliable moment to do it — there are no alarms in this extension.
  void purgeTrash();
});

// Keep the badge honest as tabs come and go.
chrome.tabs.onCreated.addListener(() => void updateBadge());
chrome.tabs.onRemoved.addListener(() => void updateBadge());

chrome.storage.onChanged.addListener((_changes, area) => {
  if (area === 'local') invalidateSearchCache();
});

registerOmnibox();

chrome.contextMenus.onClicked.addListener((info, tab) => {
  const action = menuActionFor(info.menuItemId);
  if (!action) return;

  void (async () => {
    if (action === 'save-link' && info.linkUrl) {
      await saveSingleLink(info.linkUrl, info.selectionText ?? info.linkUrl);
    } else if (action === 'save-tab' && tab?.url) {
      await saveSingleLink(tab.url, tab.title ?? tab.url);
    } else if (action === 'save-all') {
      const { settings } = await readIndex();
      await capture({ scope: 'window', action: settings.defaultSaveAction });
    }
  })();
});

chrome.commands.onCommand.addListener((command, tab) => {
  void (async () => {
    switch (command) {
      case 'save-all-tabs':
      case 'save-current-tab': {
        const { settings } = await readIndex();
        try {
          await capture({
            scope: command === 'save-all-tabs' ? 'window' : 'current-tab',
            action: settings.defaultSaveAction,
          });
        } catch (err) {
          if (!(err instanceof NothingToCaptureError)) throw err;
        }
        break;
      }

      case 'open-dashboard':
        await openDashboard();
        break;

      case 'toggle-side-panel': {
        // sidePanel.open() needs a user gesture; a command handler is one.
        const windowId = tab?.windowId ?? (await chrome.windows.getCurrent()).id;
        if (windowId !== undefined) await chrome.sidePanel.open({ windowId });
        break;
      }
    }
  })();
});

chrome.runtime.onMessage.addListener((message: Message, _sender, sendResponse) => {
  handle(message)
    .then(sendResponse)
    .catch((err: unknown) =>
      sendResponse({
        type: 'error',
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof NothingToCaptureError && { nothingToCapture: true }),
      } satisfies Response),
    );
  // Keeps the message channel open for the async work above.
  return true;
});

async function draftsFor(source: ImportSource) {
  return source === 'bookmarks' ? readBookmarkGroups() : readOpenWindowGroups();
}

async function handle(message: Message): Promise<Response> {
  switch (message.type) {
    case 'capture': {
      const result = await capture(message.request);
      await updateBadge();
      return { type: 'capture-result', result };
    }

    case 'undo-capture':
      await undoCapture(message.result);
      await updateBadge();
      return { type: 'ack' };

    case 'restore-group': {
      const index = await readIndex();
      const group = index.groups.find((g) => g.id === message.groupId);
      if (!group) return { type: 'error', error: 'That group no longer exists.' };

      const items = await readGroupItems(group.id);
      const count = await restoreItems(
        items,
        restoreOptionsFor(index.settings, group, message.newWindow),
      );
      await updateBadge();
      return { type: 'restored', count };
    }

    case 'open-item': {
      const items = await readGroupItems(message.groupId);
      const item = items.find((i) => i.id === message.itemId);
      if (!item) return { type: 'error', error: 'That link is no longer in the vault.' };

      await chrome.tabs.create({ url: item.url, active: true });
      // Feeds the recency boost in search and the stale-link review later on.
      await updateItem(message.groupId, item.id, { lastOpenedAt: Date.now() });
      return { type: 'ack' };
    }

    case 'open-dashboard':
      await openDashboard();
      return { type: 'ack' };

    case 'preview-import': {
      const { preview } = await planImport(await draftsFor(message.source));
      return { type: 'import-preview', preview };
    }

    case 'run-import': {
      const result = await runImport(await draftsFor(message.source));
      return { type: 'import-result', result };
    }

    case 'tab-count':
      return { type: 'tab-count', count: await countOpenTabs() };
  }
}
