import { describe, expect, it } from 'vitest';
import {
  defaultSettings,
  migrateIndex,
  migrateTrash,
  sanitizeItems,
  sanitizeTags,
  SCHEMA_VERSION,
} from './schema';

describe('migrateIndex', () => {
  it('returns a usable index for missing or junk input', () => {
    expect(migrateIndex(undefined).version).toBe(SCHEMA_VERSION);
    expect(migrateIndex('nonsense').groups).toEqual([]);
    expect(migrateIndex(42).settings).toEqual(defaultSettings());
    expect(migrateIndex(null).settings.defaultSaveAction).toBe('close');
  });

  it('keeps stored groups and fills in the fields a blob is missing', () => {
    const next = migrateIndex({
      version: 1,
      groups: [{ id: 'a', name: 'Work', order: 1 }],
      settings: { theme: 'dark' },
    });

    expect(next.groups).toHaveLength(1);
    expect(next.groups[0]?.name).toBe('Work');
    expect(next.groups[0]?.color).toBe('grey');
    expect(next.groups[0]?.kind).toBe('manual');
    expect(next.groups[0]?.locked).toBe(false);
    // A stored preference survives; the rest fall back to defaults.
    expect(next.settings.theme).toBe('dark');
    expect(next.settings.restoreMode).toBe('parked');
  });

  /**
   * v1 stored `restoreLazily: boolean`; v2 stores `restoreMode`. The preference has to carry
   * across, because silently resetting it would put a user who asked for cheap restores back
   * onto the mode that spikes their memory.
   */
  it('carries a v1 restoreLazily preference onto restoreMode', () => {
    expect(migrateIndex({ settings: { restoreLazily: true } }).settings.restoreMode).toBe(
      'parked',
    );
    expect(migrateIndex({ settings: { restoreLazily: false } }).settings.restoreMode).toBe(
      'eager',
    );
  });

  it('prefers an explicit restoreMode over the legacy boolean', () => {
    const next = migrateIndex({
      settings: { restoreLazily: true, restoreMode: 'discard' },
    });
    expect(next.settings.restoreMode).toBe('discard');
  });

  it('defaults dedupe scope to the target group, not the whole vault', () => {
    // Vault-wide dedupe combined with closing tabs is what closed tabs that were never
    // saved; the narrow scope is the safe default.
    expect(migrateIndex({}).settings.dedupeScope).toBe('group');
  });

  it('drops groups with no id, since their shard could never be found', () => {
    const next = migrateIndex({ groups: [{ name: 'orphan' }, { id: 'b', name: 'ok' }] });
    expect(next.groups.map((g) => g.id)).toEqual(['b']);
  });

  it('drops a duplicate id rather than letting it shadow the first group', () => {
    const next = migrateIndex({
      groups: [
        { id: 'dup', name: 'first', order: 0 },
        { id: 'dup', name: 'second', order: 1 },
      ],
    });
    expect(next.groups).toHaveLength(1);
    expect(next.groups[0]?.name).toBe('first');
  });

  it('sorts groups by stored order', () => {
    const next = migrateIndex({
      groups: [
        { id: 'c', name: 'third', order: 5 },
        { id: 'a', name: 'first', order: 1 },
        { id: 'b', name: 'second', order: 3 },
      ],
    });
    expect(next.groups.map((g) => g.name)).toEqual(['first', 'second', 'third']);
  });

  it('rejects an out-of-range colour or save action instead of trusting it', () => {
    const next = migrateIndex({
      groups: [{ id: 'a', color: 'chartreuse' }],
      settings: { defaultSaveAction: 'incinerate' },
    });
    expect(next.groups[0]?.color).toBe('grey');
    expect(next.settings.defaultSaveAction).toBe('close');
  });
});

describe('sanitizeItems', () => {
  it('drops entries with no url but keeps their siblings', () => {
    const items = sanitizeItems([
      { id: '1', url: 'https://a.test', title: 'A' },
      { id: '2', title: 'no url' },
      { id: '3', url: 'https://b.test' },
    ]);
    expect(items.map((i) => i.url)).toEqual(['https://a.test', 'https://b.test']);
  });

  it('falls back to the url when a title is missing', () => {
    const items = sanitizeItems([{ id: '1', url: 'https://a.test' }]);
    expect(items[0]?.title).toBe('https://a.test');
  });

  it('mints an id for an item that lost one', () => {
    const items = sanitizeItems([{ url: 'https://a.test' }]);
    expect(items[0]?.id).toBeTruthy();
  });

  it('returns an empty array for a shard that is not an array', () => {
    expect(sanitizeItems(undefined)).toEqual([]);
    expect(sanitizeItems({ nope: true })).toEqual([]);
  });
});

describe('sanitizeTags', () => {
  it('lowercases, trims and de-duplicates', () => {
    expect(sanitizeTags([' Work ', 'work', 'READING'])).toEqual(['work', 'reading']);
  });

  it('discards blanks and non-strings', () => {
    expect(sanitizeTags(['ok', '', '   ', 7, null])).toEqual(['ok']);
  });

  it('caps runaway tag lists', () => {
    const many = Array.from({ length: 100 }, (_, i) => `tag${i}`);
    expect(sanitizeTags(many)).toHaveLength(24);
  });
});

describe('migrateTrash', () => {
  it('returns empty trash for junk', () => {
    expect(migrateTrash(undefined)).toEqual({ groups: [], items: [] });
    expect(migrateTrash('nope')).toEqual({ groups: [], items: [] });
  });

  it('keeps recoverable entries and drops unrecoverable ones', () => {
    const trash = migrateTrash({
      groups: [
        { deletedAt: 10, meta: { id: 'g1', name: 'Gone' }, items: [{ url: 'https://a.test' }] },
        { deletedAt: 20, meta: {}, items: [] },
      ],
      items: [
        { deletedAt: 30, groupId: 'g2', groupName: 'Old', item: { url: 'https://b.test' } },
        { deletedAt: 40, groupId: 'g2', groupName: 'Old', item: { title: 'no url' } },
      ],
    });

    expect(trash.groups).toHaveLength(1);
    expect(trash.groups[0]?.items).toHaveLength(1);
    expect(trash.items).toHaveLength(1);
    expect(trash.items[0]?.item.url).toBe('https://b.test');
  });
});
