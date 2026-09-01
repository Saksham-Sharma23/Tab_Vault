import { readIndex, createGroup, appendItems, readManyGroupItems } from '@/storage/repo';
import type { GroupKind, Item } from '@/storage/schema';
import { collectTabs, draftsToItems, filterDrafts, type TabDraft } from '@/tabs/collect';
import { normalizeUrl, splitAgainst } from '@/tabs/dedupe';
import type { DraftGroup } from './bookmarks';

/** Splits captured tabs into one draft group per browser window. */
export function groupDraftsByWindow(drafts: TabDraft[], now = Date.now()): DraftGroup[] {
  const byWindow = new Map<number, TabDraft[]>();
  for (const draft of drafts) {
    const list = byWindow.get(draft.windowId) ?? [];
    list.push(draft);
    byWindow.set(draft.windowId, list);
  }

  return [...byWindow.entries()].map(([, tabs], i) => ({
    name: byWindow.size === 1 ? 'Open tabs' : `Window ${i + 1}`,
    items: draftsToItems(tabs, now),
  }));
}

export async function readOpenWindowGroups(now = Date.now()): Promise<DraftGroup[]> {
  const index = await readIndex();
  const drafts = filterDrafts(await collectTabs('all-windows'), index.settings);
  return groupDraftsByWindow(drafts, now);
}

export interface ImportPreview {
  groups: { name: string; count: number }[];
  totalItems: number;
  duplicates: number;
}

/**
 * Removes links the vault already holds, and anything repeated inside the import
 * itself, so running an import twice is a no-op rather than a doubling.
 */
export async function planImport(drafts: DraftGroup[]): Promise<{
  groups: DraftGroup[];
  preview: ImportPreview;
}> {
  const index = await readIndex();
  const shards = await readManyGroupItems(index.groups.map((g) => g.id));

  const known = new Set<string>();
  for (const items of shards.values()) {
    for (const item of items) known.add(normalizeUrl(item.url));
  }

  const groups: DraftGroup[] = [];
  let duplicates = 0;

  for (const draft of drafts) {
    const split = splitAgainst(draft.items, known);
    duplicates += split.duplicates.length;
    for (const item of split.fresh) known.add(normalizeUrl(item.url));
    if (split.fresh.length > 0) {
      groups.push({ name: draft.name, items: split.fresh, ...(draft.color && { color: draft.color }) });
    }
  }

  return {
    groups,
    preview: {
      groups: groups.map((g) => ({ name: g.name, count: g.items.length })),
      totalItems: groups.reduce((sum, g) => sum + g.items.length, 0),
      duplicates,
    },
  };
}

export interface ImportResult {
  groups: number;
  items: number;
  duplicates: number;
}

/**
 * Writes planned groups into the vault, merging into a group of the same name when one
 * already exists so a second import lands beside the first instead of next to it.
 */
export async function commitImport(
  drafts: DraftGroup[],
  kind: GroupKind = 'imported',
): Promise<ImportResult> {
  const index = await readIndex();
  const existingByName = new Map(index.groups.map((g) => [g.name.toLowerCase(), g]));

  let items = 0;
  for (const draft of drafts) {
    const existing = existingByName.get(draft.name.toLowerCase());
    if (existing) {
      await appendItems(existing.id, draft.items);
    } else {
      // Tab-group imports carry the colour Chrome showed in the strip; other sources
      // have none and fall back to the default.
      await createGroup(
        { name: draft.name, kind, ...(draft.color && { color: draft.color }) },
        draft.items,
      );
    }
    items += draft.items.length;
  }

  return { groups: drafts.length, items, duplicates: 0 };
}

export async function runImport(drafts: DraftGroup[]): Promise<ImportResult> {
  const { groups, preview } = await planImport(drafts);
  const result = await commitImport(groups);
  return { ...result, duplicates: preview.duplicates };
}

export type { Item };
