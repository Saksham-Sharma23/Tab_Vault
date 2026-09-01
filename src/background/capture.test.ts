import { beforeEach, describe, expect, it } from 'vitest';
import { installFakeChrome } from '@/test/fakeChrome';
import { capture, NothingToCaptureError, VaultWriteError } from './capture';
import { createGroup, readGroupItems, readIndex, saveSettings } from '@/storage/repo';
import { saveSingleLink } from './menus';
import { InvalidScopeError } from '@/tabs/collect';

const browser = installFakeChrome();

beforeEach(() => {
  browser.reset();
  browser.install();
});

/**
 * These are the tests that would have prevented a user losing their tabs.
 *
 * The rule they all protect is a single sentence: a tab may only be closed once its own link
 * is confirmed to be in the vault. Every failure below is a way the old code broke it.
 */
describe('capture never closes a tab it did not save', () => {
  it('saves and closes a straightforward window', async () => {
    browser.addTab({ url: 'https://a.test/1', title: 'One' });
    browser.addTab({ url: 'https://a.test/2', title: 'Two' });

    const result = await capture({ scope: 'window', action: 'close' });

    expect(result.saved).toBe(2);
    expect(result.outcome.closed).toBe(2);
    expect(result.keptOpen).toBe(0);
    expect(await readGroupItems(result.groupId)).toHaveLength(2);
  });

  /**
   * The exact shape of the original bug. Vault-wide dedupe skipped the tab, so it was never
   * written into this group — but the close list was built from every collected tab, so it
   * was closed anyway. Saving the same group twice destroyed it.
   */
  it('closes a dedupe-skipped tab only because its link is genuinely in the vault', async () => {
    await saveSettings({ dedupeScope: 'vault' });
    await createGroup({ name: 'Reading' }, [
      {
        id: 'existing',
        url: 'https://a.test/known',
        title: 'Known',
        addedAt: 1,
        tags: [],
        source: 'manual',
      },
    ]);

    browser.addTab({ url: 'https://a.test/known', title: 'Known' });
    browser.addTab({ url: 'https://a.test/new', title: 'New' });

    const result = await capture({ scope: 'window', action: 'close' });

    expect(result.saved).toBe(1);
    expect(result.duplicates).toBe(1);
    // Both close: the duplicate's link really is in the vault, verified by lookup.
    expect(result.outcome.closed).toBe(2);
    expect(result.keptOpen).toBe(0);
  });

  /**
   * The safety net. If a link is neither written now nor already present, the tab stays
   * open — no matter what the dedupe pass believed.
   */
  it('keeps a tab open when its link cannot be confirmed saved', async () => {
    browser.addTab({ url: 'https://a.test/saved', title: 'Saved' });
    const doomed = browser.addTab({ url: 'https://a.test/vanishes', title: 'Vanishes' });

    // A storage layer that quietly drops one item on write. This is what "awaiting the write
    // succeeded" cannot detect, and why the capture reads the shard back before it acts.
    const local = chrome.storage.local as unknown as {
      set: (items: Record<string, unknown>) => Promise<void>;
    };
    const realSet = local.set;
    local.set = async (items: Record<string, unknown>) => {
      const patched: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(items)) {
        patched[key] =
          key.startsWith('tv:g:') && Array.isArray(value)
            ? value.filter((item) => (item as { url: string }).url !== 'https://a.test/vanishes')
            : value;
      }
      return realSet(patched);
    };

    try {
      await expect(capture({ scope: 'window', action: 'close' })).rejects.toThrow(VaultWriteError);
    } finally {
      local.set = realSet;
    }
    // Both tabs are still open. A write it could not confirm closes nothing at all.
    expect(browser.tabs.has(doomed.id)).toBe(true);
    expect(browser.calls.remove).toHaveLength(0);
  });

  it('leaves every tab open when the action is keep', async () => {
    browser.addTab({ url: 'https://a.test/1' });
    browser.addTab({ url: 'https://a.test/2' });

    const result = await capture({ scope: 'window', action: 'keep' });

    expect(result.saved).toBe(2);
    expect(result.outcome.closed).toBe(0);
    expect(browser.tabs.size).toBe(2);
  });
});

/**
 * `scope: 'group'` with no id used to fall through to Chrome's TAB_GROUP_ID_NONE (-1), which
 * matches every ungrouped tab in every window. With `action: 'close'` that request would
 * close the user's entire browser.
 */
describe('group scope requires a real group', () => {
  it('refuses a group capture with no group id instead of matching ungrouped tabs', async () => {
    browser.addTab({ url: 'https://a.test/loose-1', groupId: -1 });
    browser.addTab({ url: 'https://a.test/loose-2', groupId: -1 });

    await expect(
      // The union makes this unrepresentable in TypeScript; the cast reproduces a request
      // arriving over the message boundary with the field missing.
      capture({ scope: 'group', action: 'close' } as never),
    ).rejects.toThrow(InvalidScopeError);

    expect(browser.tabs.size).toBe(2);
    expect(browser.calls.remove).toHaveLength(0);
  });

  it('refuses a negative group id', async () => {
    browser.addTab({ url: 'https://a.test/loose', groupId: -1 });
    await expect(
      capture({ scope: 'group', nativeGroupId: -1, action: 'close' }),
    ).rejects.toThrow(InvalidScopeError);
    expect(browser.tabs.size).toBe(1);
  });

  it('captures only the named group, leaving loose tabs alone', async () => {
    browser.groups.set(7, { id: 7, title: 'Research', color: 'blue' });
    browser.addTab({ url: 'https://a.test/in-1', groupId: 7 });
    browser.addTab({ url: 'https://a.test/in-2', groupId: 7 });
    const loose = browser.addTab({ url: 'https://a.test/loose', groupId: -1 });

    const result = await capture({ scope: 'group', nativeGroupId: 7, action: 'close' });

    expect(result.saved).toBe(2);
    expect(browser.tabs.has(loose.id)).toBe(true);
  });

  it('refuses a tabs capture with no ids', async () => {
    browser.addTab({ url: 'https://a.test/1' });
    await expect(capture({ scope: 'tabs', action: 'close' } as never)).rejects.toThrow(
      InvalidScopeError,
    );
    expect(browser.tabs.size).toBe(1);
  });
});

/**
 * A single-tab save is a bookmark-shaped action, not a session.
 *
 * It used to mint a whole group named after the page, so a week of quick saves left a vault
 * full of one-item groups. Worse, the right-click-a-link path already did the sensible thing
 * and filed into an Inbox — the same intent produced two different results depending on which
 * menu you used.
 */
describe('single-tab saves land in the Inbox', () => {
  it('creates the Inbox rather than a group named after the page', async () => {
    browser.addTab({ url: 'https://a.test/article', title: 'Some Article', active: true });

    const result = await capture({ scope: 'current-tab', action: 'keep' });

    expect(result.groupName).toBe('Inbox');
    expect(result.createdGroup).toBe(false);

    const index = await readIndex();
    expect(index.groups.map((g) => g.name)).toEqual(['Inbox']);
  });

  it('appends to an existing Inbox instead of making a second one', async () => {
    browser.addTab({ url: 'https://a.test/one', title: 'One', active: true });
    await capture({ scope: 'current-tab', action: 'keep' });

    // A different tab, saved separately.
    for (const tab of browser.tabs.values()) tab.active = false;
    browser.addTab({ url: 'https://a.test/two', title: 'Two', active: true });
    const second = await capture({ scope: 'current-tab', action: 'keep' });

    const index = await readIndex();
    expect(index.groups.filter((g) => g.name === 'Inbox')).toHaveLength(1);
    expect(await readGroupItems(second.groupId)).toHaveLength(2);
  });

  it('shares the Inbox with the right-click-a-link path', async () => {
    await saveSingleLink('https://a.test/from-link', 'From a link');

    browser.addTab({ url: 'https://a.test/from-tab', title: 'From a tab', active: true });
    const result = await capture({ scope: 'current-tab', action: 'keep' });

    const index = await readIndex();
    expect(index.groups).toHaveLength(1);
    expect(await readGroupItems(result.groupId)).toHaveLength(2);
  });

  it('still creates a session group for a multi-tab save', async () => {
    browser.addTab({ url: 'https://a.test/1' });
    browser.addTab({ url: 'https://a.test/2' });
    browser.addTab({ url: 'https://a.test/3' });

    const result = await capture({ scope: 'window', action: 'keep' });

    expect(result.createdGroup).toBe(true);
    expect(result.groupName).not.toBe('Inbox');
  });

  it('honours an explicit name even for one tab', async () => {
    browser.addTab({ url: 'https://a.test/one', title: 'One', active: true });

    const result = await capture({ scope: 'current-tab', action: 'keep', name: 'Reading' });

    expect(result.groupName).toBe('Reading');
    expect(result.createdGroup).toBe(true);
  });

  it('keeps the title of a user-named Chrome group, even with one tab in it', async () => {
    // The user already decided what this group is called; a single member does not make it
    // an ad-hoc save.
    browser.groups.set(7, { id: 7, title: 'Research', color: 'blue' });
    browser.addTab({ url: 'https://a.test/only', groupId: 7 });

    const result = await capture({ scope: 'group', nativeGroupId: 7, action: 'keep' });

    expect(result.groupName).toBe('Research');
    expect(result.createdGroup).toBe(true);
  });

  it('uses the Inbox for one tab from an UNTITLED Chrome group', async () => {
    browser.groups.set(8, { id: 8, title: '', color: 'grey' });
    browser.addTab({ url: 'https://a.test/only', groupId: 8 });

    const result = await capture({ scope: 'group', nativeGroupId: 8, action: 'keep' });

    expect(result.groupName).toBe('Inbox');
  });

  it('honours an explicit target group even for one tab', async () => {
    const target = await createGroup({ name: 'Research' });
    browser.addTab({ url: 'https://a.test/one', active: true });

    const result = await capture({
      scope: 'current-tab',
      action: 'keep',
      targetGroupId: target.id,
    });

    expect(result.groupId).toBe(target.id);
  });
});

describe('capture filters and errors', () => {
  it('skips internal pages and says so', async () => {
    browser.addTab({ url: 'chrome://settings' });
    browser.addTab({ url: 'https://a.test/real' });

    const result = await capture({ scope: 'window', action: 'close' });

    expect(result.saved).toBe(1);
    expect(result.filtered).toBe(1);
  });

  it('refuses when every tab was filtered out', async () => {
    browser.addTab({ url: 'chrome://settings' });
    await expect(capture({ scope: 'window', action: 'close' })).rejects.toThrow(
      NothingToCaptureError,
    );
    expect(browser.tabs.size).toBe(1);
  });

  it('defaults dedupe to the destination group, so a link may live in two projects', async () => {
    await createGroup({ name: 'Reading' }, [
      {
        id: 'existing',
        url: 'https://a.test/shared',
        title: 'Shared',
        addedAt: 1,
        tags: [],
        source: 'manual',
      },
    ]);
    browser.addTab({ url: 'https://a.test/shared' });

    const result = await capture({ scope: 'window', action: 'keep' });

    // Group-scoped dedupe: a new group has nothing in it, so this is not a duplicate.
    expect(result.saved).toBe(1);
    expect(result.duplicates).toBe(0);
  });

  it('records the capture under one group with the native group name', async () => {
    browser.groups.set(7, { id: 7, title: 'Research', color: 'blue' });
    browser.addTab({ url: 'https://a.test/1', groupId: 7 });

    const result = await capture({ scope: 'group', nativeGroupId: 7, action: 'keep' });

    const index = await readIndex();
    const group = index.groups.find((g) => g.id === result.groupId);
    expect(group?.name).toBe('Research');
    expect(group?.color).toBe('blue');
  });
});
