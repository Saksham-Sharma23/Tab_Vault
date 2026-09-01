import { beforeEach, describe, expect, it } from 'vitest';
import { installFakeChrome } from '@/test/fakeChrome';
import { parkedUrl, restoreItems, unparkUrl } from './restore';
import type { Item } from '@/storage/schema';

const browser = installFakeChrome();

function item(url: string, title = url): Item {
  return { id: url, url, title, addedAt: 1, tags: [], source: 'tab' };
}

const many = (n: number) => Array.from({ length: n }, (_, i) => item(`https://r.test/${i}`, `P${i}`));

beforeEach(() => {
  browser.reset();
  browser.install();
});

/**
 * The bug this file exists to prevent.
 *
 * The old restore called `chrome.tabs.discard()` immediately after `chrome.tabs.create()`.
 * `create` resolves before the navigation commits, so discarding at that moment leaves a tab
 * with no navigation entry — visible in the strip, permanently blank, unable to load. It was
 * the default, so it happened on every restore, and it is how a user lost their session.
 *
 * The fake browser models this faithfully: discarding an uncommitted tab clears its URL, and
 * `brokenTabs()` reports exactly those tabs.
 */
describe('restore never produces a blank, unloadable tab', () => {
  it('parked mode never calls discard at all', async () => {
    const report = await restoreItems(many(5), { mode: 'parked', asGroup: null });

    expect(report.opened).toBe(5);
    expect(browser.calls.discard).toHaveLength(0);
    expect(browser.brokenTabs()).toHaveLength(0);
  });

  it('parked tabs carry the real URL in their own address', async () => {
    await restoreItems([item('https://real.test/page', 'Real Page')], {
      mode: 'parked',
      asGroup: null,
    });

    const [tab] = [...browser.tabs.values()];
    // The URL is not lost to the browser's memory manager — it is right there in the page's
    // own query string, which is why it survives a restart.
    expect(unparkUrl(tab!.url)).toEqual({ url: 'https://real.test/page', title: 'Real Page' });
  });

  it('discard mode waits for commit, so no tab is left blank', async () => {
    const report = await restoreItems(many(6), { mode: 'discard', asGroup: null });

    expect(report.opened).toBe(6);
    expect(browser.calls.discard.length).toBeGreaterThan(0);
    // Every discarded tab had committed first, so every one can come back.
    expect(browser.brokenTabs()).toHaveLength(0);
    for (const tab of browser.tabs.values()) {
      expect(tab.url).not.toBe('');
    }
  });

  it('leaves a tab loaded rather than discarding one that never committed', async () => {
    // A browser that stalls: nothing commits on its own.
    browser.autoCommit = false;

    const restore = restoreItems(many(2), {
      mode: 'discard',
      asGroup: null,
      commitTimeoutMs: 50,
    });
    // Let the creates land, then commit only the first tab. The second never commits.
    await Promise.resolve();
    await Promise.resolve();
    browser.commit(1);

    await restore;

    // The stalled tab was left loaded rather than discarded, so it is still usable. An
    // undiscarded tab costs memory; a tab discarded before it committed costs the page.
    expect(browser.brokenTabs()).toHaveLength(0);
    expect(browser.tabs.get(2)?.discarded).toBe(false);
    expect(browser.tabs.get(2)?.url).not.toBe('');
  });

  it('eager mode loads everything and discards nothing', async () => {
    const report = await restoreItems(many(3), { mode: 'eager', asGroup: null });

    expect(report.opened).toBe(3);
    expect(browser.calls.discard).toHaveLength(0);
    for (const tab of browser.tabs.values()) {
      expect(tab.url).toMatch(/^https:\/\/r\.test\//);
    }
  });
});

describe('restore reports what it could not open', () => {
  it('records a failure instead of swallowing it', async () => {
    const real = chrome.tabs.create as unknown as (props: { url?: string }) => Promise<unknown>;
    (chrome.tabs as unknown as { create: unknown }).create = async (props: { url?: string }) => {
      // The parked URL percent-encodes its target, so match on the decoded form.
      if (decodeURIComponent(props.url ?? '').includes('r.test/2')) {
        throw new Error('Tab could not be created');
      }
      return real(props);
    };

    const report = await restoreItems(many(4), { mode: 'parked', asGroup: null });

    (chrome.tabs as unknown as { create: unknown }).create = real;

    expect(report.opened).toBe(3);
    expect(report.failed).toHaveLength(1);
    // The URL is named, so the user can go and get it rather than silently losing it.
    expect(report.failed[0]?.url).toBe('https://r.test/2');
    expect(report.failed[0]?.reason).toContain('could not be created');
  });

  it('opens the remaining tabs after one fails', async () => {
    const real = chrome.tabs.create;
    let calls = 0;
    (chrome.tabs as unknown as { create: unknown }).create = async (props: { url?: string }) => {
      calls += 1;
      if (calls === 1) throw new Error('nope');
      return (real as (p: unknown) => Promise<unknown>)(props);
    };

    const report = await restoreItems(many(5), { mode: 'parked', asGroup: null });
    (chrome.tabs as unknown as { create: unknown }).create = real;

    expect(report.opened).toBe(4);
    expect(report.failed).toHaveLength(1);
  });

  it('reports nothing for an empty restore', async () => {
    const report = await restoreItems([], { mode: 'parked', asGroup: null });
    expect(report).toEqual({ opened: 0, failed: [], grouped: false, mode: 'parked' });
  });
});

/**
 * The old new-window path took `items[0]`, opened the window on it, then sliced it off the
 * list. That item was never grouped, never parked, and silently lost if the window failed to
 * open.
 */
describe('new-window restore keeps every item', () => {
  it('opens every item, including the first', async () => {
    const items = many(4);
    const report = await restoreItems(items, { mode: 'parked', asGroup: null, newWindow: true });

    expect(report.opened).toBe(4);

    const opened = [...browser.tabs.values()]
      .map((tab) => unparkUrl(tab.url)?.url)
      .filter(Boolean);
    for (const entry of items) expect(opened).toContain(entry.url);
  });

  it('groups every restored tab, first one included', async () => {
    const report = await restoreItems(many(3), {
      mode: 'parked',
      asGroup: { title: 'Research', color: 'blue' },
      newWindow: true,
    });

    expect(report.grouped).toBe(true);
    const grouped = [...browser.tabs.values()].filter((tab) => tab.groupId >= 0);
    expect(grouped).toHaveLength(3);
  });

  it('falls back to the current window rather than dropping the restore', async () => {
    (chrome.windows as unknown as { create: unknown }).create = async () => {
      throw new Error('no window');
    };

    const report = await restoreItems(many(3), { mode: 'parked', asGroup: null, newWindow: true });
    expect(report.opened).toBe(3);
  });
});

describe('native group is recreated', () => {
  /**
   * A native group wrapping one tab is all overhead and no grouping: Chrome renders a
   * coloured header and a collapse arrow around a single tab the user then has to unpick.
   */
  it('does not wrap a single restored tab in a group', async () => {
    const report = await restoreItems([item('https://solo.test/page', 'Solo')], {
      mode: 'parked',
      asGroup: { title: 'Inbox', color: 'blue' },
    });

    expect(report.opened).toBe(1);
    expect(report.grouped).toBe(false);
    expect(browser.groups.size).toBe(0);
    expect([...browser.tabs.values()].every((tab) => tab.groupId < 0)).toBe(true);
  });

  it('still groups two or more', async () => {
    const report = await restoreItems(many(2), {
      mode: 'parked',
      asGroup: { title: 'Pair', color: 'green' },
    });

    expect(report.grouped).toBe(true);
    expect(browser.groups.size).toBe(1);
  });

  it('applies the saved name and colour', async () => {
    await restoreItems(many(3), {
      mode: 'parked',
      asGroup: { title: 'Reading', color: 'yellow' },
    });

    const [group] = [...browser.groups.values()];
    expect(group?.title).toBe('Reading');
    expect(group?.color).toBe('yellow');
  });
});

describe('parked URL round trip', () => {
  it('survives characters that need encoding', () => {
    const url = 'https://x.test/a?b=1&c=two#frag';
    const title = 'Title & "quotes" — dash';
    expect(unparkUrl(parkedUrl(url, title))).toEqual({ url, title });
  });

  it('returns null for a page that is not parked', () => {
    expect(unparkUrl('https://example.test/')).toBeNull();
  });
});
