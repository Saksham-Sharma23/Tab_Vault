import {
  purgeTrash,
  readGroupItems,
  readIndex,
  updateItem,
  updateItems,
} from '@/storage/repo';
import { hasFindings, reconcileVault } from '@/storage/recover';
import { restoreItems, restoreOptionsFor } from '@/tabs/actions';
import { countOpenTabs } from '@/tabs/collect';
import { readBookmarkGroups } from '@/ingest/bookmarks';
import { planImport, readOpenWindowGroups, runImport } from '@/ingest/session';
import { readTabGroupDrafts } from '@/ingest/tabGroups';
import { updateBadge } from './badge';
import { capture, NothingToCaptureError, undoCapture } from './capture';
import {
  menuActionFor,
  registerMenus,
  resolveTabMenuTarget,
  saveSingleLink,
  TAB_GROUP_ID_NONE,
} from './menus';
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
const TRASH_ALARM = 'tv:purge-trash';

/**
 * Repairs any drift between the index and the shards before anything else runs.
 *
 * An earlier version of the storage layer could drop a group from the index while leaving
 * its shard on disk — links the user could no longer see. This finds them and puts them
 * back, and is cheap enough on a healthy vault to run unconditionally.
 */
async function startup(): Promise<void> {
  const report = await reconcileVault();
  if (hasFindings(report)) {
    console.info('[Tab Vault] vault repaired', report);
    if (report.recoveredItems > 0) {
      await openDashboard('#recovered');
    }
  }
}

chrome.runtime.onInstalled.addListener(async (details) => {
  registerMenus();
  await startup();
  await updateBadge();
  // onStartup never fires for a profile that is already running, so the sweep is scheduled
  // here as well as there.
  chrome.alarms.create(TRASH_ALARM, { periodInMinutes: 720, delayInMinutes: 1 });
  if (details.reason === 'install') {
    // A vault that starts empty looks broken. Send new users to the import screen.
    await openDashboard('#welcome');
  }
});

chrome.runtime.onStartup.addListener(() => {
  registerMenus();
  void startup().then(() => updateBadge());
  chrome.alarms.create(TRASH_ALARM, { periodInMinutes: 720, delayInMinutes: 1 });
});

/**
 * The trash TTL used to be swept only on `onStartup`, which never fires for anyone who
 * leaves Chrome running for weeks — their trash grew without bound.
 */
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === TRASH_ALARM) void purgeTrash();
});

/**
 * Keep the badge honest as tabs come and go, without letting it stampede.
 *
 * Every update is a full `tabs.query({})`. Restoring a 100-tab group fires 100 create events,
 * and answering each one individually starves the worker at exactly the moment it is doing
 * the most important work.
 */
let badgeTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleBadge(): void {
  clearTimeout(badgeTimer);
  badgeTimer = setTimeout(() => void updateBadge(), 250);
}

chrome.tabs.onCreated.addListener(scheduleBadge);
chrome.tabs.onRemoved.addListener(scheduleBadge);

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
      return;
    }

    if (action === 'save-page') {
      if (tab?.url) await saveSingleLink(tab.url, tab.title ?? tab.url);
      return;
    }

    // Everything else came from the tab strip and captures real tabs.
    if (tab?.id === undefined || tab.windowId === undefined) return;

    // Chrome hands the menu every selected tab; read them so a multi-tab selection
    // saves as one group rather than one tab.
    const highlighted = await chrome.tabs.query({ highlighted: true, windowId: tab.windowId });
    const target = resolveTabMenuTarget(
      action,
      { tabId: tab.id, windowId: tab.windowId, groupId: tab.groupId ?? TAB_GROUP_ID_NONE },
      highlighted
        .filter((t) => t.id !== undefined)
        .map((t) => ({ tabId: t.id as number })),
    );

    try {
      await capture({ ...target.target, action: target.saveAction });
      await updateBadge();
    } catch (err) {
      if (!(err instanceof NothingToCaptureError)) throw err;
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
  switch (source) {
    case 'bookmarks':
      return readBookmarkGroups();
    case 'tab-groups':
      return readTabGroupDrafts();
    case 'session':
      return readOpenWindowGroups();
  }
}

/**
 * Records that these links were just opened, in ONE write.
 *
 * Feeds the recency boost in search. Doing this per item was N read-modify-write cycles
 * against a single shard — the pattern that dropped updates before writes were serialized.
 */
async function stampOpened(
  groupId: string,
  items: { id: string; url: string }[],
  failed: { url: string }[],
): Promise<void> {
  const failedUrls = new Set(failed.map((f) => f.url));
  const opened = items.filter((item) => !failedUrls.has(item.url));
  if (opened.length === 0) return;

  const now = Date.now();
  await updateItems(groupId, new Map(opened.map((item) => [item.id, { lastOpenedAt: now }])));
}

async function handle(message: Message): Promise<Response> {
  switch (message.type) {
    case 'capture': {
      const result = await capture(message.request);
      await updateBadge();
      return { type: 'capture-result', result };
    }

    case 'undo-capture': {
      const { reopenFailed } = await undoCapture(message.result);
      await updateBadge();
      return { type: 'undone', reopenFailed };
    }

    case 'restore-group': {
      const index = await readIndex();
      const group = index.groups.find((g) => g.id === message.groupId);
      if (!group) return { type: 'error', error: 'That group no longer exists.' };

      const items = await readGroupItems(group.id);
      const report = await restoreItems(
        items,
        restoreOptionsFor(index.settings, group, message.newWindow),
      );
      await stampOpened(group.id, items, report.failed);
      await updateBadge();
      return { type: 'restored', report };
    }

    case 'open-items': {
      const index = await readIndex();
      const group = index.groups.find((g) => g.id === message.groupId);
      if (!group) return { type: 'error', error: 'That group no longer exists.' };

      const wanted = new Set(message.itemIds);
      const all = await readGroupItems(group.id);
      const items = all.filter((item) => wanted.has(item.id));
      if (items.length === 0) return { type: 'error', error: 'Those links are no longer saved.' };

      // Through the same batched engine as a restore. Opening these one at a time meant one
      // active tab per link and one shard write per link, against the same shard.
      const report = await restoreItems(items, {
        mode: index.settings.restoreMode,
        asGroup: null,
      });
      await stampOpened(group.id, items, report.failed);
      await updateBadge();
      return { type: 'restored', report };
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
