import { beforeEach, describe, expect, it } from 'vitest';
import { installFakeChrome } from '@/test/fakeChrome';
import { TRASH_TTL_MS, type Item } from './schema';
import {
  appendItems,
  createGroup,
  deleteGroup,
  deleteItems,
  moveItems,
  purgeTrash,
  readGroupItems,
  readIndex,
  readTrash,
  restoreTrashedGroup,
  restoreTrashedItem,
  updateGroupMeta,
  writeGroupItems,
} from './repo';

const storage = installFakeChrome();

beforeEach(() => {
  storage.reset();
  storage.install();
});

function item(url: string): Item {
  return { id: url, url, title: url, addedAt: 0, tags: [], source: 'tab' };
}

describe('group count integrity', () => {
  it('tracks the shard length through every write path', async () => {
    const group = await createGroup({ name: 'Work' }, [item('https://a.test')]);
    expect((await readIndex()).groups[0]?.count).toBe(1);

    await appendItems(group.id, [item('https://b.test'), item('https://c.test')]);
    expect((await readIndex()).groups[0]?.count).toBe(3);

    await deleteItems(group.id, ['https://b.test']);
    expect((await readIndex()).groups[0]?.count).toBe(2);

    await writeGroupItems(group.id, []);
    expect((await readIndex()).groups[0]?.count).toBe(0);
  });

  it('keeps both sides consistent when items move between groups', async () => {
    const from = await createGroup({ name: 'Inbox' }, [item('https://a.test'), item('https://b.test')]);
    const to = await createGroup({ name: 'Reading' });

    await moveItems(from.id, to.id, ['https://a.test']);

    const index = await readIndex();
    const counts = Object.fromEntries(index.groups.map((g) => [g.name, g.count]));
    expect(counts).toEqual({ Inbox: 1, Reading: 1 });
    expect((await readGroupItems(to.id)).map((i) => i.url)).toEqual(['https://a.test']);
    expect((await readGroupItems(from.id)).map((i) => i.url)).toEqual(['https://b.test']);
  });

  it('ignores a move onto the group the items already live in', async () => {
    const group = await createGroup({ name: 'Work' }, [item('https://a.test')]);
    await moveItems(group.id, group.id, ['https://a.test']);
    expect((await readGroupItems(group.id))).toHaveLength(1);
  });
});

describe('deleteGroup', () => {
  it('moves the group and its items to the trash and frees the shard', async () => {
    const group = await createGroup({ name: 'Work' }, [item('https://a.test')]);
    expect(await deleteGroup(group.id)).toBe(true);

    expect((await readIndex()).groups).toHaveLength(0);
    expect(storage.data[`tv:g:${group.id}`]).toBeUndefined();

    const trash = await readTrash();
    expect(trash.groups).toHaveLength(1);
    expect(trash.groups[0]?.items).toHaveLength(1);
  });

  it('refuses to delete a locked group', async () => {
    const group = await createGroup({ name: 'Important' }, [item('https://a.test')]);
    await updateGroupMeta(group.id, { locked: true });

    expect(await deleteGroup(group.id)).toBe(false);
    expect((await readIndex()).groups).toHaveLength(1);
  });
});

describe('restore from trash', () => {
  it('brings a deleted group back with its items', async () => {
    const group = await createGroup({ name: 'Work', color: 'blue' }, [item('https://a.test')]);
    await deleteGroup(group.id);
    await restoreTrashedGroup(group.id);

    const index = await readIndex();
    expect(index.groups).toHaveLength(1);
    expect(index.groups[0]?.name).toBe('Work');
    expect(index.groups[0]?.color).toBe('blue');
    expect(index.groups[0]?.count).toBe(1);
    expect(await readTrash()).toMatchObject({ groups: [] });
  });

  it('returns a deleted item to its original group', async () => {
    const group = await createGroup({ name: 'Work' }, [item('https://a.test'), item('https://b.test')]);
    await deleteItems(group.id, ['https://a.test']);
    await restoreTrashedItem('https://a.test');

    const urls = (await readGroupItems(group.id)).map((i) => i.url);
    expect(urls).toContain('https://a.test');
    expect((await readIndex()).groups[0]?.count).toBe(2);
  });

  it('recreates the group when the original is gone, rather than failing', async () => {
    const group = await createGroup({ name: 'Work' }, [item('https://a.test')]);
    await deleteItems(group.id, ['https://a.test']);
    await deleteGroup(group.id);

    await restoreTrashedItem('https://a.test');

    const index = await readIndex();
    expect(index.groups).toHaveLength(1);
    expect(index.groups[0]?.name).toBe('Work');
    expect(index.groups[0]?.count).toBe(1);
  });
});

describe('purgeTrash', () => {
  it('keeps an entry sitting exactly on the TTL boundary', async () => {
    const group = await createGroup({ name: 'Work' }, [item('https://a.test')]);
    await deleteGroup(group.id);

    const deletedAt = (await readTrash()).groups[0]!.deletedAt;
    expect(await purgeTrash(deletedAt + TRASH_TTL_MS)).toBe(0);
    expect((await readTrash()).groups).toHaveLength(1);
  });

  it('drops an entry one millisecond past the TTL', async () => {
    const group = await createGroup({ name: 'Work' }, [item('https://a.test')]);
    await deleteGroup(group.id);

    const deletedAt = (await readTrash()).groups[0]!.deletedAt;
    expect(await purgeTrash(deletedAt + TRASH_TTL_MS + 1)).toBe(1);
    expect((await readTrash()).groups).toHaveLength(0);
  });

  it('purges groups and items in the same sweep', async () => {
    const group = await createGroup({ name: 'Work' }, [item('https://a.test'), item('https://b.test')]);
    await deleteItems(group.id, ['https://a.test']);
    await deleteGroup(group.id);

    expect(await purgeTrash(Date.now() + TRASH_TTL_MS + 1)).toBe(2);
    expect(await readTrash()).toEqual({ groups: [], items: [] });
  });
});

describe('createGroup ordering', () => {
  it('puts the newest group first', async () => {
    await createGroup({ name: 'first' });
    await createGroup({ name: 'second' });
    const index = await readIndex();
    expect(index.groups.map((g) => g.name)).toEqual(['second', 'first']);
  });
});
