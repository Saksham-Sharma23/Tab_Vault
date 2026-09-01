import { beforeEach, describe, expect, it } from 'vitest';
import { installFakeChrome } from '@/test/fakeChrome';
import { emptyReport, hasFindings, planRecovery, reconcileVault } from './recover';
import { createGroup, readIndex, readGroupItems, shardKey } from './repo';
import { readUrlIndex } from './urlIndex';
import { defaultIndex, type GroupMeta, type Item, type VaultIndex } from './schema';

const browser = installFakeChrome();

beforeEach(() => {
  browser.reset();
  browser.install();
});

function item(url: string): Item {
  return { id: url, url, title: url, addedAt: 1, tags: [], source: 'tab' };
}

function group(id: string, count: number): GroupMeta {
  return {
    id,
    name: id,
    color: 'grey',
    kind: 'manual',
    createdAt: 1,
    updatedAt: 1,
    count,
    collapsed: false,
    locked: false,
    order: 0,
  };
}

function indexWith(...groups: GroupMeta[]): VaultIndex {
  return { ...defaultIndex(), groups };
}

/**
 * The repair path for vaults already damaged by the old storage layer.
 *
 * Before writes were locked and atomic, a dropped index entry left its shard on disk —
 * links the user could no longer see anywhere in the UI. These tests cover getting them
 * back, because a user whose groups vanished needs the fix to be retroactive.
 */
describe('planRecovery', () => {
  it('re-attaches a shard the index has lost', () => {
    const shards = new Map([['orphan', [item('https://o.test/1'), item('https://o.test/2')]]]);
    const plan = planRecovery(indexWith(), shards);

    expect(plan.report.orphanedShards).toBe(1);
    expect(plan.report.recoveredItems).toBe(2);
    expect(plan.index.groups).toHaveLength(1);
    expect(plan.index.groups[0]?.id).toBe('orphan');
    expect(plan.itemsByGroup.get('orphan')).toHaveLength(2);
  });

  it('names a recovered group after what it holds', () => {
    const shards = new Map([['orphan', [item('https://o.test/1')]]]);
    const plan = planRecovery(indexWith(), shards);
    expect(plan.index.groups[0]?.name).toMatch(/^Recovered 1 link · /);
  });

  it('locks a recovered group so it cannot be swept away unseen', () => {
    const shards = new Map([['orphan', [item('https://o.test/1')]]]);
    const plan = planRecovery(indexWith(), shards);
    expect(plan.index.groups[0]?.locked).toBe(true);
  });

  it('drops an index entry whose shard is gone', () => {
    const plan = planRecovery(indexWith(group('ghost', 5)), new Map());
    expect(plan.report.danglingGroups).toBe(1);
    expect(plan.index.groups).toHaveLength(0);
  });

  it('corrects a count that drifted from its shard', () => {
    const shards = new Map([['a', [item('https://a.test/1')]]]);
    const plan = planRecovery(indexWith(group('a', 99)), shards);
    expect(plan.report.correctedCounts).toBe(1);
    expect(plan.index.groups[0]?.count).toBe(1);
  });

  it('ignores an empty orphaned shard, which carries nothing worth recovering', () => {
    const plan = planRecovery(indexWith(), new Map([['empty', []]]));
    expect(plan.report.orphanedShards).toBe(0);
    expect(plan.index.groups).toHaveLength(0);
  });

  it('reports nothing for a healthy vault', () => {
    const shards = new Map([['a', [item('https://a.test/1')]]]);
    const plan = planRecovery(indexWith(group('a', 1)), shards);
    expect(hasFindings(plan.report)).toBe(false);
  });

  it('gives every surviving group a distinct order', () => {
    const shards = new Map([
      ['a', [item('https://a.test/1')]],
      ['orphan', [item('https://o.test/1')]],
    ]);
    const plan = planRecovery(indexWith(group('a', 1)), shards);
    const orders = plan.index.groups.map((g) => g.order);
    expect(new Set(orders).size).toBe(orders.length);
  });

  it('starts from an empty report', () => {
    expect(hasFindings(emptyReport())).toBe(false);
  });
});

describe('reconcileVault against real storage', () => {
  it('brings an orphaned shard back into the index', async () => {
    // Exactly the damage the old unlocked read-modify-write produced: a shard on disk that
    // no index entry points at.
    browser.data[shardKey('lost')] = [item('https://lost.test/1'), item('https://lost.test/2')];

    const report = await reconcileVault();

    expect(report.orphanedShards).toBe(1);
    expect(report.recoveredItems).toBe(2);

    const index = await readIndex();
    expect(index.groups.map((g) => g.id)).toContain('lost');
    expect(await readGroupItems('lost')).toHaveLength(2);
  });

  it('rebuilds the URL index so dedupe and close-safety work again', async () => {
    browser.data[shardKey('lost')] = [item('https://lost.test/1')];

    await reconcileVault();

    const urls = await readUrlIndex();
    expect(urls['https://lost.test/1']).toEqual({
      groupId: 'lost',
      itemId: 'https://lost.test/1',
    });
  });

  it('leaves a healthy vault untouched', async () => {
    await createGroup({ name: 'Fine' }, [item('https://fine.test/1')]);
    const before = JSON.stringify(await readIndex());

    const report = await reconcileVault();

    expect(hasFindings(report)).toBe(false);
    expect(JSON.stringify(await readIndex())).toBe(before);
  });

  it('is safe to run twice', async () => {
    browser.data[shardKey('lost')] = [item('https://lost.test/1')];

    await reconcileVault();
    const second = await reconcileVault();

    expect(second.orphanedShards).toBe(0);
    expect((await readIndex()).groups.filter((g) => g.id === 'lost')).toHaveLength(1);
  });
});
