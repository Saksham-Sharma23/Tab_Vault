import { describe, expect, it } from 'vitest';
import type { Item } from '@/storage/schema';
import { parseQuery, searchItems, type SearchDoc } from './query';

const NOW = Date.parse('2026-08-10T12:00:00Z');

function doc(over: Partial<Item> & { url: string }, groupName = 'Inbox'): SearchDoc {
  const item: Item = {
    id: over.url,
    title: over.url,
    addedAt: NOW,
    tags: [],
    source: 'tab',
    ...over,
  };
  return { item, groupId: 'g1', groupName };
}

const titles = (hits: { item: Item }[]) => hits.map((h) => h.item.title);

describe('parseQuery', () => {
  it('separates free text from tag and group filters', () => {
    expect(parseQuery('rust tag:async group:work borrow')).toEqual({
      terms: ['rust', 'borrow'],
      tags: ['async'],
      group: 'work',
    });
  });

  it('treats a bare prefix as ordinary text', () => {
    expect(parseQuery('tag: group:').terms).toEqual(['tag:', 'group:']);
  });
});

describe('searchItems', () => {
  const docs = [
    doc({ url: 'https://doc.rust-lang.org/book', title: 'The Rust Programming Language' }),
    doc({ url: 'https://github.com/rust-lang/rust', title: 'rust-lang/rust' }),
    doc({ url: 'https://example.com/a', title: 'Trusted computing' }),
    doc({ url: 'https://blog.test/async', title: 'Async patterns', tags: ['rust', 'async'] }),
  ];

  it('returns nothing for an empty query', () => {
    expect(searchItems(docs, '   ', { now: NOW })).toEqual([]);
  });

  it('ranks a title prefix above a mid-word match', () => {
    const hits = searchItems(docs, 'rust', { now: NOW });
    // "rust-lang/rust" starts with the term; "Trusted" only contains it mid-word.
    expect(hits[0]?.item.title).toBe('rust-lang/rust');
    expect(titles(hits)).toContain('Trusted computing');
    expect(titles(hits).indexOf('Trusted computing')).toBeGreaterThan(0);
  });

  it('ranks an exact tag above a mid-word title match', () => {
    const hits = searchItems(docs, 'rust', { now: NOW });
    expect(titles(hits).indexOf('Async patterns')).toBeLessThan(
      titles(hits).indexOf('Trusted computing'),
    );
  });

  it('ANDs terms so more words narrow the results', () => {
    expect(searchItems(docs, 'rust', { now: NOW }).length).toBeGreaterThan(1);
    expect(titles(searchItems(docs, 'rust programming', { now: NOW }))).toEqual([
      'The Rust Programming Language',
    ]);
  });

  it('matches on host as well as title', () => {
    expect(titles(searchItems(docs, 'github', { now: NOW }))).toEqual(['rust-lang/rust']);
  });

  it('filters by tag without needing free text', () => {
    expect(titles(searchItems(docs, 'tag:async', { now: NOW }))).toEqual(['Async patterns']);
  });

  it('requires every tag in a multi-tag filter', () => {
    expect(searchItems(docs, 'tag:rust tag:async', { now: NOW })).toHaveLength(1);
    expect(searchItems(docs, 'tag:rust tag:missing', { now: NOW })).toHaveLength(0);
  });

  it('filters by group name', () => {
    const mixed = [doc({ url: 'https://a.test', title: 'A' }, 'Work'), doc({ url: 'https://b.test', title: 'B' }, 'Home')];
    expect(titles(searchItems(mixed, 'group:work', { now: NOW }))).toEqual(['A']);
  });

  it('honours the result limit', () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      doc({ url: `https://x.test/${i}`, title: `Match ${i}` }),
    );
    expect(searchItems(many, 'match', { now: NOW, limit: 10 })).toHaveLength(10);
  });

  it('lets recency break a tie without overturning a stronger field match', () => {
    const old = doc({ url: 'https://a.test', title: 'Tabs guide', addedAt: NOW - 60 * 86_400_000 });
    const fresh = doc({ url: 'https://b.test', title: 'Tabs guide', addedAt: NOW });
    expect(titles(searchItems([old, fresh], 'tabs', { now: NOW }))).toEqual([
      'Tabs guide',
      'Tabs guide',
    ]);
    expect(searchItems([old, fresh], 'tabs', { now: NOW })[0]?.item.url).toBe('https://b.test');

    // A fresh URL-only match must still lose to a stale title match.
    const staleTitle = doc({ url: 'https://c.test', title: 'Tabs', addedAt: NOW - 60 * 86_400_000 });
    const freshUrl = doc({ url: 'https://tabs.test/x', title: 'Unrelated', addedAt: NOW });
    expect(searchItems([freshUrl, staleTitle], 'tabs', { now: NOW })[0]?.item.title).toBe('Tabs');
  });

  it('does not crash on an unparseable stored url', () => {
    const broken = [doc({ url: 'not a url', title: 'Broken' })];
    expect(titles(searchItems(broken, 'broken', { now: NOW }))).toEqual(['Broken']);
  });

  it('escapes regex metacharacters in the query', () => {
    const special = [doc({ url: 'https://a.test', title: 'C++ notes' })];
    expect(() => searchItems(special, 'c++', { now: NOW })).not.toThrow();
    expect(titles(searchItems(special, 'c++', { now: NOW }))).toEqual(['C++ notes']);
  });
});
