import { describe, expect, it } from 'vitest';
import type { TabDraft } from '@/tabs/collect';
import { nameForNativeGroup, tabGroupsToDrafts, type NativeGroup } from './tabGroups';

function tab(tabId: number, nativeGroupId: number): TabDraft {
  return {
    tabId,
    windowId: 10,
    url: `https://example.com/${tabId}`,
    title: `Tab ${tabId}`,
    pinned: false,
    active: false,
    index: 0,
    nativeGroupId,
  };
}

const groups: NativeGroup[] = [
  { id: 1, title: 'Research', color: 'blue' },
  { id: 2, title: 'Shopping', color: 'pink' },
];

describe('tabGroupsToDrafts', () => {
  it('creates one draft per native group, keeping its name and colour', () => {
    const drafts = tabGroupsToDrafts(groups, [tab(1, 1), tab(2, 1), tab(3, 2)], 1000);

    expect(drafts).toHaveLength(2);
    expect(drafts[0]).toMatchObject({ name: 'Research', color: 'blue' });
    expect(drafts[0]?.items).toHaveLength(2);
    expect(drafts[1]).toMatchObject({ name: 'Shopping', color: 'pink' });
    expect(drafts[1]?.items).toHaveLength(1);
  });

  it('leaves ungrouped tabs alone', () => {
    const drafts = tabGroupsToDrafts(groups, [tab(1, 1), tab(2, -1), tab(3, -1)], 1000);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]?.items).toHaveLength(1);
  });

  it('drops a group whose tabs were all filtered out', () => {
    // The caller filters internal pages before this runs, so a group can arrive empty.
    const drafts = tabGroupsToDrafts(groups, [tab(3, 2)], 1000);
    expect(drafts.map((d) => d.name)).toEqual(['Shopping']);
  });

  it('returns nothing when no groups exist', () => {
    expect(tabGroupsToDrafts([], [tab(1, -1)], 1000)).toEqual([]);
    expect(tabGroupsToDrafts(groups, [], 1000)).toEqual([]);
  });

  it('stamps the items with the given time and marks them as tabs', () => {
    const drafts = tabGroupsToDrafts(groups, [tab(1, 1)], 4242);
    expect(drafts[0]?.items[0]).toMatchObject({ addedAt: 4242, source: 'tab' });
  });
});

describe('nameForNativeGroup', () => {
  it('uses the title the user gave the group', () => {
    expect(nameForNativeGroup({ id: 1, title: 'Research', color: 'blue' }, 4)).toBe('Research');
  });

  it('names an untitled group by colour and size, not "Untitled"', () => {
    // Colour is the only thing an untitled group shows in the tab strip, so it is the
    // only handle the user has for recognising it.
    expect(nameForNativeGroup({ id: 1, title: '', color: 'green' }, 6)).toBe('Green group · 6 tabs');
    expect(nameForNativeGroup({ id: 1, title: '   ', color: 'red' }, 1)).toBe('Red group · 1 tab');
  });
});
