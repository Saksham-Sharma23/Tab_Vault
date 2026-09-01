import type { GroupColor, Item, RestoreMode, Settings } from '@/storage/schema';

/**
 * Reopening saved links.
 *
 * This module exists because the previous implementation destroyed sessions. It created a
 * tab and immediately called `chrome.tabs.discard()` on it — but `tabs.create` resolves as
 * soon as the tab object exists, long before its navigation has committed. Discarding a tab
 * with no committed navigation entry leaves nothing to reload from, so the tab renders blank
 * and can never load. It was on by default, so it happened on every restore.
 *
 * Three rules follow from that, and they are the whole design:
 *
 *   1. Never discard a tab that has not committed. The default mode never discards at all.
 *   2. Never swallow a failure. Every tab that does not open is reported with its URL, so
 *      the user can retry rather than silently losing it.
 *   3. Never open unboundedly. Restores are batched, because a hundred simultaneous
 *      `tabs.create` calls is itself a way to lose tabs.
 */

/** How many tabs to open at once. Large enough to be quick, small enough not to stampede. */
const BATCH_SIZE = 8;

/** How long to wait for a tab's navigation to commit before giving up on discarding it. */
const COMMIT_TIMEOUT_MS = 10_000;

/**
 * Fewest tabs worth recreating a native Chrome tab group for.
 *
 * Two. A group wrapping a single tab is all overhead and no grouping.
 */
const MIN_GROUP_SIZE = 2;

export interface RestoreFailure {
  url: string;
  title: string;
  reason: string;
}

export interface RestoreReport {
  opened: number;
  failed: RestoreFailure[];
  /** Whether the tabs ended up in a native Chrome tab group, when one was asked for. */
  grouped: boolean;
  mode: RestoreMode;
}

export interface RestoreOptions {
  /** Open into a brand new window instead of the current one. */
  newWindow?: boolean;
  /** Recreate the saved group as a native Chrome tab group. */
  asGroup?: { title: string; color: GroupColor } | null;
  mode: RestoreMode;
  /** How long to wait for a commit before leaving a tab loaded. Overridable for tests. */
  commitTimeoutMs?: number;
}

/** The parked page that holds a URL without loading it. */
const PARKED_PATH = 'src/ui/parked/index.html';

export function parkedUrl(url: string, title: string): string {
  const base = chrome.runtime.getURL(PARKED_PATH);
  const params = new URLSearchParams({ u: url, t: title });
  return `${base}?${params.toString()}`;
}

/** Reads the real URL back out of a parked page URL, or null if it is not one. */
export function unparkUrl(parked: string): { url: string; title: string } | null {
  try {
    const parsed = new URL(parked);
    if (!parsed.pathname.endsWith('/' + PARKED_PATH) && !parsed.pathname.endsWith(PARKED_PATH)) {
      return null;
    }
    const url = parsed.searchParams.get('u');
    if (!url) return null;
    return { url, title: parsed.searchParams.get('t') ?? url };
  } catch {
    return null;
  }
}

/**
 * Resolves once the tab has committed a navigation, or rejects.
 *
 * `status: 'complete'` is the signal that there is a real navigation entry to reload from.
 * A tab removed while we wait rejects immediately rather than hanging until the timeout.
 */
function waitForCommit(tabId: number, timeoutMs = COMMIT_TIMEOUT_MS): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;

    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      if (err) reject(err);
      else resolve();
    };

    const onUpdated = (id: number, info: chrome.tabs.TabChangeInfo) => {
      if (id === tabId && info.status === 'complete') finish();
    };
    const onRemoved = (id: number) => {
      if (id === tabId) finish(new Error('Tab was closed before it finished loading.'));
    };

    const timer = setTimeout(
      () => finish(new Error('Tab did not finish loading in time.')),
      timeoutMs,
    );

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    // It may already be complete; check once rather than waiting for an event that has been
    // and gone.
    void chrome.tabs.get(tabId).then(
      (tab) => {
        if (tab.status === 'complete') finish();
      },
      () => finish(new Error('Tab no longer exists.')),
    );
  });
}

interface OpenTarget {
  item: Item;
  url: string;
}

/** What URL a tab should actually be created with, given the mode. */
function targetFor(item: Item, mode: RestoreMode): OpenTarget {
  return {
    item,
    url: mode === 'parked' ? parkedUrl(item.url, item.title) : item.url,
  };
}

function failure(item: Item, reason: unknown): RestoreFailure {
  return {
    url: item.url,
    title: item.title,
    reason: reason instanceof Error ? reason.message : String(reason),
  };
}

/**
 * Reopens saved links, batched, with every failure recorded.
 *
 * Order of operations matters: tabs are created, then grouped, and only then — in `discard`
 * mode alone — waited on and discarded. Grouping has to happen while the ids from `create`
 * are still valid, and discarding has to happen after a commit that grouping does not wait
 * for.
 */
export async function restoreItems(
  items: Item[],
  options: RestoreOptions,
): Promise<RestoreReport> {
  const report: RestoreReport = { opened: 0, failed: [], grouped: false, mode: options.mode };
  if (items.length === 0) return report;

  let windowId: number | undefined;
  if (options.newWindow) {
    try {
      // Created empty, with no url. The old code passed items[0] here and then sliced it off
      // the list, so that item was never grouped, never parked, and silently lost if the
      // window failed to open.
      const created = await chrome.windows.create({ focused: true });
      windowId = created?.id;
    } catch {
      // Fall back to the current window rather than dropping the whole restore.
      windowId = undefined;
    }
  }

  const targets = items.map((item) => targetFor(item, options.mode));
  const tabIds: number[] = [];

  for (let i = 0; i < targets.length; i += BATCH_SIZE) {
    const batch = targets.slice(i, i + BATCH_SIZE);

    const results = await Promise.allSettled(
      batch.map((target) =>
        chrome.tabs.create({
          url: target.url,
          // Only the very first tab of an eager restore takes focus; everything else loads
          // quietly so the restore does not yank the user around.
          active: options.mode === 'eager' && i === 0 && batch[0] === target,
          ...(windowId !== undefined && { windowId }),
        }),
      ),
    );

    results.forEach((result, index) => {
      const target = batch[index]!;
      if (result.status === 'fulfilled') {
        if (result.value.id !== undefined) tabIds.push(result.value.id);
        report.opened += 1;
      } else {
        report.failed.push(failure(target.item, result.reason));
      }
    });
  }

  // A native group of one is visual noise: it adds a coloured header and a collapse arrow
  // to a single tab, and Chrome renders it as a group the user then has to unpick. Restoring
  // one link should just open a tab.
  if (options.asGroup && tabIds.length >= MIN_GROUP_SIZE) {
    try {
      const groupId = await chrome.tabs.group({
        tabIds,
        ...(windowId !== undefined && { createProperties: { windowId } }),
      });
      await chrome.tabGroups.update(groupId, {
        title: options.asGroup.title,
        color: options.asGroup.color,
      });
      report.grouped = true;
    } catch {
      // Grouping is a nicety; the links are already open, which is the point.
    }
  }

  if (options.mode === 'discard') {
    await discardCommitted(tabIds, options.commitTimeoutMs);
  }

  return report;
}

/**
 * Waits for each tab to commit, then discards it.
 *
 * A tab that does not commit in time is LEFT LOADED. That is the entire lesson of the bug
 * this replaces: an undiscarded tab costs memory, while a tab discarded before it committed
 * costs the user the page.
 */
async function discardCommitted(tabIds: number[], timeoutMs?: number): Promise<void> {
  for (let i = 0; i < tabIds.length; i += BATCH_SIZE) {
    const batch = tabIds.slice(i, i + BATCH_SIZE);
    await Promise.allSettled(
      batch.map(async (tabId) => {
        await waitForCommit(tabId, timeoutMs ?? COMMIT_TIMEOUT_MS);
        await chrome.tabs.discard(tabId);
      }),
    );
  }
}

/** Reopens plain URLs — the undo path, which has no Items to work from. */
export async function restoreUrls(urls: string[]): Promise<{ opened: number; failed: RestoreFailure[] }> {
  const opened: number[] = [];
  const failed: RestoreFailure[] = [];

  for (let i = 0; i < urls.length; i += BATCH_SIZE) {
    const batch = urls.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map((url) => chrome.tabs.create({ url, active: false })),
    );
    results.forEach((result, index) => {
      const url = batch[index]!;
      if (result.status === 'fulfilled') opened.push(1);
      else {
        failed.push({
          url,
          title: url,
          reason: result.reason instanceof Error ? result.reason.message : String(result.reason),
        });
      }
    });
  }

  return { opened: opened.length, failed };
}

export function restoreOptionsFor(
  settings: Settings,
  group: { name: string; color: GroupColor },
  newWindow: boolean,
): RestoreOptions {
  return {
    newWindow,
    mode: settings.restoreMode,
    asGroup: settings.restoreAsNativeGroup ? { title: group.name, color: group.color } : null,
  };
}
