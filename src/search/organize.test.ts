import { describe, expect, it } from 'vitest';
import {
  bucketByStaleness,
  clusterByDomain,
  domainOf,
  lastTouched,
  suggestGroup,
  summarize,
  tierFor,
} from './organize';
import type { Item } from '@/storage/schema';

const NOW = 1_700_000_000_000;
const DAY = 86_400_000;

function item(over: Partial<Item> = {}): Item {
  return {
    id: Math.random().toString(36).slice(2),
    url: 'https://example.com/page',
    title: 'Page',
    addedAt: NOW,
    tags: [],
    source: 'tab',
    ...over,
  };
}

describe('lastTouched', () => {
  it('prefers the more recent of added and opened', () => {
    expect(lastTouched(item({ addedAt: 100, lastOpenedAt: 500 }))).toBe(500);
    expect(lastTouched(item({ addedAt: 900, lastOpenedAt: 500 }))).toBe(900);
  });

  it('falls back to addedAt when never opened', () => {
    expect(lastTouched(item({ addedAt: 42 }))).toBe(42);
  });
});

describe('tierFor', () => {
  it('places links in the right band', () => {
    expect(tierFor(item({ addedAt: NOW - 2 * DAY }), NOW)).toBe('fresh');
    expect(tierFor(item({ addedAt: NOW - 20 * DAY }), NOW)).toBe('recent');
    expect(tierFor(item({ addedAt: NOW - 60 * DAY }), NOW)).toBe('ageing');
    expect(tierFor(item({ addedAt: NOW - 200 * DAY }), NOW)).toBe('stale');
  });

  it('counts a reopen as fresh even for an old link', () => {
    const revived = item({ addedAt: NOW - 300 * DAY, lastOpenedAt: NOW - DAY });
    expect(tierFor(revived, NOW)).toBe('fresh');
  });

  it('treats a link with no timestamp as stale, not fresh', () => {
    // Claiming it is fresh would hide it from exactly the review it needs.
    expect(tierFor(item({ addedAt: 0 }), NOW)).toBe('stale');
  });

  it('puts a boundary link in the older band', () => {
    expect(tierFor(item({ addedAt: NOW - 7 * DAY }), NOW)).toBe('recent');
    expect(tierFor(item({ addedAt: NOW - 90 * DAY }), NOW)).toBe('stale');
  });
});

describe('bucketByStaleness', () => {
  it('keeps every tier, including empty ones, in a fixed order', () => {
    const buckets = bucketByStaleness([item({ addedAt: NOW })], NOW);
    expect(buckets.map((b) => b.tier.id)).toEqual(['fresh', 'recent', 'ageing', 'stale']);
    expect(buckets[0]?.items).toHaveLength(1);
    expect(buckets[3]?.items).toHaveLength(0);
  });

  it('sorts each tier with the most recently touched first', () => {
    const older = item({ addedAt: NOW - 5 * DAY, title: 'older' });
    const newer = item({ addedAt: NOW - DAY, title: 'newer' });
    const [fresh] = bucketByStaleness([older, newer], NOW);
    expect(fresh?.items.map((i) => i.title)).toEqual(['newer', 'older']);
  });
});

describe('domainOf', () => {
  it('strips www and keeps the registrable pair', () => {
    expect(domainOf('https://www.example.com/a/b')).toBe('example.com');
    expect(domainOf('https://docs.rust-lang.org/book')).toBe('rust-lang.org');
  });

  it('keeps a bare two-label host as is', () => {
    expect(domainOf('https://example.com')).toBe('example.com');
  });

  it('returns empty for something unparseable', () => {
    expect(domainOf('not a url')).toBe('');
  });
});

describe('clusterByDomain', () => {
  it('groups by site, biggest first', () => {
    const items = [
      item({ url: 'https://a.com/1' }),
      item({ url: 'https://a.com/2' }),
      item({ url: 'https://a.com/3' }),
      item({ url: 'https://b.com/1' }),
      item({ url: 'https://b.com/2' }),
    ];
    const clusters = clusterByDomain(items);
    expect(clusters.map((c) => [c.domain, c.items.length])).toEqual([
      ['a.com', 3],
      ['b.com', 2],
    ]);
  });

  it('drops the one-off long tail', () => {
    const items = [
      item({ url: 'https://a.com/1' }),
      item({ url: 'https://a.com/2' }),
      item({ url: 'https://lonely.com/1' }),
    ];
    expect(clusterByDomain(items).map((c) => c.domain)).toEqual(['a.com']);
  });
});

describe('suggestGroup', () => {
  const incoming = [item({ url: 'https://a.com/x' }), item({ url: 'https://b.com/y' })];

  it('picks the group sharing the most domains', () => {
    const suggestion = suggestGroup(incoming, [
      { id: 'g1', name: 'Unrelated', items: [item({ url: 'https://z.com/1' })] },
      {
        id: 'g2',
        name: 'Research',
        items: [item({ url: 'https://a.com/old' }), item({ url: 'https://b.com/old' })],
      },
    ]);
    expect(suggestion).toEqual({ groupId: 'g2', groupName: 'Research', overlap: 2 });
  });

  it('suggests nothing when the overlap is too thin', () => {
    // One shared site is coincidence, not a filing signal.
    const suggestion = suggestGroup(incoming, [
      { id: 'g1', name: 'Barely', items: [item({ url: 'https://a.com/old' })] },
    ]);
    expect(suggestion).toBeNull();
  });

  it('suggests nothing for an empty vault', () => {
    expect(suggestGroup(incoming, [])).toBeNull();
  });
});

describe('summarize', () => {
  it('counts links, sites and the stale pile', () => {
    const stats = summarize(
      [
        item({ url: 'https://a.com/1', addedAt: NOW }),
        item({ url: 'https://a.com/2', addedAt: NOW - 200 * DAY }),
        item({ url: 'https://b.com/1', addedAt: NOW - 300 * DAY }),
      ],
      NOW,
    );
    expect(stats).toEqual({
      total: 3,
      stale: 2,
      domains: 2,
      topDomain: { domain: 'a.com', count: 2 },
    });
  });

  it('handles an empty vault', () => {
    expect(summarize([], NOW)).toEqual({ total: 0, stale: 0, domains: 0, topDomain: null });
  });
});
