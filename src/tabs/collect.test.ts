import { describe, expect, it } from 'vitest';
import { defaultSettings } from '@/storage/schema';
import { filterDrafts, suggestGroupColor, suggestGroupName, type TabDraft } from './collect';
import { planClose } from './actions';

function draft(over: Partial<TabDraft> = {}): TabDraft {
  return {
    tabId: 1,
    windowId: 10,
    url: 'https://example.com',
    title: 'Example',
    pinned: false,
    active: false,
    nativeGroupId: -1,
    index: 0,
    ...over,
  };
}

describe('filterDrafts', () => {
  it('skips internal and pinned tabs by default', () => {
    const drafts = [
      draft({ tabId: 1, url: 'https://a.test' }),
      draft({ tabId: 2, url: 'chrome://extensions' }),
      draft({ tabId: 3, url: 'https://b.test', pinned: true }),
    ];
    expect(filterDrafts(drafts, defaultSettings()).map((d) => d.tabId)).toEqual([1]);
  });

  it('keeps pinned tabs when the user turns that filter off', () => {
    const drafts = [draft({ tabId: 3, url: 'https://b.test', pinned: true })];
    const settings = { ...defaultSettings(), skipPinned: false };
    expect(filterDrafts(drafts, settings)).toHaveLength(1);
  });

  it('keeps internal pages when the user turns that filter off', () => {
    const drafts = [draft({ url: 'chrome://extensions' })];
    const settings = { ...defaultSettings(), skipInternal: false };
    expect(filterDrafts(drafts, settings)).toHaveLength(1);
  });
});

describe('suggestGroupName', () => {
  const now = Date.parse('2026-08-10T14:30:00Z');

  it('reuses the native tab group title when every tab came from one group', () => {
    const drafts = [draft({ tabId: 1, nativeGroupId: 7 }), draft({ tabId: 2, nativeGroupId: 7 })];
    const groups = new Map([[7, { title: 'Research', color: 'blue' as const }]]);
    expect(suggestGroupName(drafts, groups, now)).toBe('Research');
  });

  it('falls back to a count and timestamp across mixed groups', () => {
    const drafts = [draft({ tabId: 1, nativeGroupId: 7 }), draft({ tabId: 2, nativeGroupId: -1 })];
    const groups = new Map([[7, { title: 'Research', color: 'blue' as const }]]);
    expect(suggestGroupName(drafts, groups, now)).toMatch(/^2 tabs · /);
  });

  it('falls back when the single native group has no title of its own', () => {
    const drafts = [draft({ tabId: 1, nativeGroupId: 7 })];
    const groups = new Map([[7, { title: '', color: 'blue' as const }]]);
    expect(suggestGroupName(drafts, groups, now)).toBe('Example');
  });

  it('names a lone tab after its title', () => {
    const drafts = [draft({ title: 'Some article' })];
    expect(suggestGroupName(drafts, new Map(), now)).toBe('Some article');
  });

  it('truncates a very long single-tab title', () => {
    const name = suggestGroupName([draft({ title: 'x'.repeat(200) })], new Map(), now);
    expect(name).toHaveLength(58);
    expect(name.endsWith('…')).toBe(true);
  });

  it('inherits the native group colour, and only when unambiguous', () => {
    const groups = new Map([[7, { title: 'Research', color: 'blue' as const }]]);
    expect(suggestGroupColor([draft({ nativeGroupId: 7 })], groups)).toBe('blue');
    expect(
      suggestGroupColor([draft({ tabId: 1, nativeGroupId: 7 }), draft({ tabId: 2 })], groups),
    ).toBe('grey');
  });
});

describe('planClose', () => {
  it('flags a window that would be emptied, so it can be kept alive', () => {
    const drafts = [draft({ tabId: 1, windowId: 10 }), draft({ tabId: 2, windowId: 10 })];
    const open = new Map([[10, [1, 2]]]);
    expect(planClose(drafts, open)).toEqual({ tabIds: [1, 2], windowsToKeepAlive: [10] });
  });

  it('leaves a window alone when a tab survives in it', () => {
    const drafts = [draft({ tabId: 1, windowId: 10 })];
    const open = new Map([[10, [1, 2]]]);
    expect(planClose(drafts, open).windowsToKeepAlive).toEqual([]);
  });

  it('handles several windows independently', () => {
    const drafts = [
      draft({ tabId: 1, windowId: 10 }),
      draft({ tabId: 2, windowId: 10 }),
      draft({ tabId: 3, windowId: 20 }),
    ];
    const open = new Map([
      [10, [1, 2]],
      [20, [3, 4]],
    ]);
    const plan = planClose(drafts, open);
    expect(plan.windowsToKeepAlive).toEqual([10]);
    expect(plan.tabIds).toEqual([1, 2, 3]);
  });
});
