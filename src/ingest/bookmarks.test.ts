import { describe, expect, it } from 'vitest';
import { flattenBookmarkTree, type BookmarkNode } from './bookmarks';
import { groupDraftsByWindow } from './session';
import type { TabDraft } from '@/tabs/collect';

const tree: BookmarkNode[] = [
  {
    id: '0',
    title: '',
    children: [
      {
        id: '1',
        title: 'Bookmarks bar',
        children: [
          { id: '10', title: 'Example', url: 'https://example.com' },
          {
            id: '11',
            title: 'Dev',
            children: [
              { id: '110', title: 'Rust', url: 'https://rust-lang.org' },
              {
                id: '111',
                title: 'Async',
                children: [{ id: '1110', title: 'Tokio', url: 'https://tokio.rs' }],
              },
            ],
          },
          { id: '12', title: 'Empty folder', children: [] },
        ],
      },
      {
        id: '2',
        title: 'Other bookmarks',
        children: [{ id: '20', title: 'Internal', url: 'chrome://settings' }],
      },
    ],
  },
];

describe('flattenBookmarkTree', () => {
  const groups = flattenBookmarkTree(tree, 1000);

  it('names groups by their folder path rather than nesting them', () => {
    expect(groups.map((g) => g.name)).toEqual([
      'Bookmarks bar',
      'Bookmarks bar / Dev',
      'Bookmarks bar / Dev / Async',
    ]);
  });

  it('keeps each folder only its own direct links', () => {
    expect(groups[0]?.items.map((i) => i.url)).toEqual(['https://example.com']);
    expect(groups[1]?.items.map((i) => i.url)).toEqual(['https://rust-lang.org']);
    expect(groups[2]?.items.map((i) => i.url)).toEqual(['https://tokio.rs']);
  });

  it('drops folders that would import nothing', () => {
    // "Empty folder" has no links, and "Other bookmarks" holds only a chrome:// page.
    expect(groups.map((g) => g.name)).not.toContain('Bookmarks bar / Empty folder');
    expect(groups.map((g) => g.name)).not.toContain('Other bookmarks');
  });

  it('marks imported links so their origin stays visible', () => {
    expect(groups.every((g) => g.items.every((i) => i.source === 'bookmark'))).toBe(true);
    expect(groups[0]?.items[0]?.addedAt).toBe(1000);
  });

  it('falls back to the url when a bookmark has no title', () => {
    const untitled = flattenBookmarkTree(
      [{ id: '0', title: '', children: [{ id: '1', title: '', url: 'https://a.test' }] }],
      1000,
    );
    expect(untitled[0]?.items[0]?.title).toBe('https://a.test');
  });

  it('returns nothing for an empty tree', () => {
    expect(flattenBookmarkTree([])).toEqual([]);
  });
});

describe('groupDraftsByWindow', () => {
  function draft(tabId: number, windowId: number): TabDraft {
    return {
      tabId,
      windowId,
      url: `https://a.test/${tabId}`,
      title: `Tab ${tabId}`,
      pinned: false,
      active: false,
      index: 0,
      nativeGroupId: -1,
    };
  }

  it('uses a plain name when everything is in one window', () => {
    const groups = groupDraftsByWindow([draft(1, 10), draft(2, 10)]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.name).toBe('Open tabs');
    expect(groups[0]?.items).toHaveLength(2);
  });

  it('numbers the groups when several windows are open', () => {
    const groups = groupDraftsByWindow([draft(1, 10), draft(2, 20), draft(3, 10)]);
    expect(groups.map((g) => g.name)).toEqual(['Window 1', 'Window 2']);
    expect(groups[0]?.items).toHaveLength(2);
    expect(groups[1]?.items).toHaveLength(1);
  });
});
