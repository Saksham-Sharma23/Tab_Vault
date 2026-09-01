import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeChrome } from '@/test/fakeChrome';
import {
  appendItems,
  createGroup,
  deleteItems,
  isShardKey,
  groupIdFromShardKey,
  moveItems,
  readGroupItems,
  readIndex,
  updateItem,
  vaultHasUrl,
} from './repo';
import { readUrlIndex } from './urlIndex';
import type { Item } from './schema';

const storage = installFakeChrome();

function item(url: string, title = url): Item {
  return {
    id: crypto.randomUUID(),
    url,
    title,
    addedAt: Date.now(),
    tags: [],
    source: 'tab',
  };
}

/** Every shard key currently on disk, whether or not the index knows about it. */
function shardIdsOnDisk(): string[] {
  return Object.keys(storage.data).filter(isShardKey).map(groupIdFromShardKey);
}

beforeEach(() => {
  storage.reset();
  storage.install();
  vi.useRealTimers();
});

/**
 * These are the tests that would have caught the bug that lost a user's tabs.
 *
 * Every mutation in repo.ts is a read-modify-write with an `await` between the read and the
 * write. The fake storage is async, so those awaits are real interleaving points — running
 * mutations concurrently here reproduces exactly what happens when the popup, the dashboard
 * and the service worker all write at once.
 */
describe('concurrent writes never lose a group', () => {
  it('keeps every group when many are created at once', async () => {
    const names = Array.from({ length: 25 }, (_, i) => `Group ${i}`);

    await Promise.all(names.map((name) => createGroup({ name }, [item(`https://x.test/${name}`)])));

    const index = await readIndex();
    expect(index.groups).toHaveLength(25);
    expect(new Set(index.groups.map((g) => g.name))).toEqual(new Set(names));
  });

  it('leaves no shard orphaned by concurrent creation', async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => createGroup({ name: `G${i}` }, [item(`https://o.test/${i}`)])),
    );

    const index = await readIndex();
    const indexed = new Set(index.groups.map((g) => g.id));
    const onDisk = shardIdsOnDisk();

    // Both directions matter: a shard with no index entry is an invisible group, and an
    // index entry with no shard is a group that renders as empty.
    for (const id of onDisk) expect(indexed.has(id)).toBe(true);
    for (const id of indexed) expect(onDisk).toContain(id);
  });

  it('assigns every group a distinct order', async () => {
    await Promise.all(
      Array.from({ length: 15 }, (_, i) => createGroup({ name: `Ordered ${i}` })),
    );

    const index = await readIndex();
    const orders = index.groups.map((g) => g.order);
    expect(new Set(orders).size).toBe(orders.length);
  });
});

describe('concurrent writes to one shard', () => {
  it('keeps every appended item', async () => {
    const group = await createGroup({ name: 'Busy' });

    await Promise.all(
      Array.from({ length: 30 }, (_, i) => appendItems(group.id, [item(`https://a.test/${i}`)])),
    );

    const items = await readGroupItems(group.id);
    expect(items).toHaveLength(30);
    expect(new Set(items.map((i) => i.url)).size).toBe(30);
  });

  it('applies every concurrent item patch', async () => {
    const seeded = Array.from({ length: 20 }, (_, i) => item(`https://p.test/${i}`));
    const group = await createGroup({ name: 'Patched' }, seeded);

    // This is the bulk-open shape: N read-modify-writes against the same shard at once.
    await Promise.all(
      seeded.map((entry, i) => updateItem(group.id, entry.id, { lastOpenedAt: 1000 + i })),
    );

    const items = await readGroupItems(group.id);
    expect(items.every((i) => i.lastOpenedAt !== undefined)).toBe(true);
  });

  it('keeps the denormalised count in step with the shard', async () => {
    const group = await createGroup({ name: 'Counted' });
    await Promise.all(
      Array.from({ length: 12 }, (_, i) => appendItems(group.id, [item(`https://c.test/${i}`)])),
    );

    const index = await readIndex();
    const items = await readGroupItems(group.id);
    expect(index.groups.find((g) => g.id === group.id)?.count).toBe(items.length);
  });

  it('does not lose items when deletes and appends interleave', async () => {
    const seeded = Array.from({ length: 10 }, (_, i) => item(`https://d.test/${i}`));
    const group = await createGroup({ name: 'Mixed' }, seeded);

    await Promise.all([
      deleteItems(group.id, [seeded[0]!.id, seeded[1]!.id]),
      appendItems(group.id, [item('https://d.test/new-a')]),
      appendItems(group.id, [item('https://d.test/new-b')]),
    ]);

    const items = await readGroupItems(group.id);
    // 10 seeded - 2 deleted + 2 appended
    expect(items).toHaveLength(10);
    expect(items.some((i) => i.url === 'https://d.test/new-a')).toBe(true);
    expect(items.some((i) => i.url === 'https://d.test/new-b')).toBe(true);
  });
});

describe('moveItems is atomic', () => {
  it('never leaves an item in both groups or neither', async () => {
    const seeded = Array.from({ length: 6 }, (_, i) => item(`https://m.test/${i}`));
    const from = await createGroup({ name: 'From' }, seeded);
    const to = await createGroup({ name: 'To' });

    await moveItems(from.id, to.id, seeded.slice(0, 3).map((i) => i.id));

    const left = await readGroupItems(from.id);
    const right = await readGroupItems(to.id);

    expect(left).toHaveLength(3);
    expect(right).toHaveLength(3);
    expect(left.length + right.length).toBe(6);

    const leftIds = new Set(left.map((i) => i.id));
    for (const moved of right) expect(leftIds.has(moved.id)).toBe(false);
  });

  it('updates both counts in the same write', async () => {
    const seeded = Array.from({ length: 4 }, (_, i) => item(`https://mc.test/${i}`));
    const from = await createGroup({ name: 'Src' }, seeded);
    const to = await createGroup({ name: 'Dst' });

    await moveItems(from.id, to.id, [seeded[0]!.id]);

    const index = await readIndex();
    expect(index.groups.find((g) => g.id === from.id)?.count).toBe(3);
    expect(index.groups.find((g) => g.id === to.id)?.count).toBe(1);
  });
});

describe('URL index tracks the shards', () => {
  it('answers membership for a saved link', async () => {
    await createGroup({ name: 'Indexed' }, [item('https://known.test/page')]);
    expect(await vaultHasUrl('https://known.test/page')).toBe(true);
    expect(await vaultHasUrl('https://unknown.test/page')).toBe(false);
  });

  it('normalises before comparing, so tracking params do not create a miss', async () => {
    await createGroup({ name: 'Indexed' }, [item('https://known.test/page')]);
    expect(await vaultHasUrl('https://known.test/page?utm_source=news')).toBe(true);
  });

  it('forgets a link once it is deleted', async () => {
    const entry = item('https://gone.test/page');
    const group = await createGroup({ name: 'Temp' }, [entry]);
    expect(await vaultHasUrl(entry.url)).toBe(true);

    await deleteItems(group.id, [entry.id]);
    expect(await vaultHasUrl(entry.url)).toBe(false);
  });

  it('stays consistent across concurrent writes', async () => {
    const group = await createGroup({ name: 'Race' });
    const urls = Array.from({ length: 20 }, (_, i) => `https://r.test/${i}`);

    await Promise.all(urls.map((url) => appendItems(group.id, [item(url)])));

    const urlIndex = await readUrlIndex();
    const items = await readGroupItems(group.id);
    expect(Object.keys(urlIndex)).toHaveLength(items.length);
    for (const url of urls) expect(await vaultHasUrl(url)).toBe(true);
  });
});
