import {
  createGroup,
  hardDeleteGroup,
  readVault,
  type VaultSnapshot,
} from './repo';
import {
  isGroupColor,
  sanitizeItems,
  SCHEMA_VERSION,
  type GroupColor,
  type GroupMeta,
  type Item,
} from './schema';
import { commitImport, planImport } from '@/ingest/session';
import type { DraftGroup } from '@/ingest/bookmarks';

export const EXPORT_FORMAT = 'tab-vault';

export interface ExportGroup {
  name: string;
  color: GroupColor;
  createdAt: number;
  items: Item[];
}

export interface ExportDocument {
  format: typeof EXPORT_FORMAT;
  version: number;
  exportedAt: number;
  groups: ExportGroup[];
}

export function buildExport(snapshot: VaultSnapshot, now = Date.now()): ExportDocument {
  return {
    format: EXPORT_FORMAT,
    version: SCHEMA_VERSION,
    exportedAt: now,
    groups: snapshot.index.groups.map((group: GroupMeta) => ({
      name: group.name,
      color: group.color,
      createdAt: group.createdAt,
      items: snapshot.itemsByGroup.get(group.id) ?? [],
    })),
  };
}

export async function exportVault(): Promise<ExportDocument> {
  return buildExport(await readVault());
}

export type ParseResult =
  | { ok: true; doc: ExportDocument }
  | { ok: false; error: string };

/**
 * Validates an export file chosen by the user.
 *
 * Same posture as `migrateIndex`: this is untrusted input that must never throw, and a
 * partially-broken file should still yield whatever links survive rather than nothing.
 * Only two things are fatal — unparseable JSON, and a file that is clearly not ours.
 */
export function parseExport(raw: string): ParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'That file is not valid JSON.' };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, error: 'That file does not contain a Tab Vault export.' };
  }

  const doc = parsed as Partial<ExportDocument>;
  if (doc.format !== EXPORT_FORMAT) {
    return { ok: false, error: 'That file was not exported from Tab Vault.' };
  }
  if (!Array.isArray(doc.groups)) {
    return { ok: false, error: 'That export has no groups in it.' };
  }

  const groups: ExportGroup[] = doc.groups
    .map((group, i) => {
      const source = group as Partial<ExportGroup>;
      const items = sanitizeItems(source?.items);
      if (items.length === 0) return null;
      return {
        name: typeof source.name === 'string' && source.name ? source.name : `Imported ${i + 1}`,
        color: isGroupColor(source.color) ? source.color : 'grey',
        createdAt: Number.isFinite(source.createdAt) ? (source.createdAt as number) : Date.now(),
        items,
      };
    })
    .filter((group): group is ExportGroup => group !== null);

  if (groups.length === 0) {
    return { ok: false, error: 'That export contained no readable links.' };
  }

  return {
    ok: true,
    doc: {
      format: EXPORT_FORMAT,
      version: Number.isFinite(doc.version) ? (doc.version as number) : SCHEMA_VERSION,
      exportedAt: Number.isFinite(doc.exportedAt) ? (doc.exportedAt as number) : Date.now(),
      groups,
    },
  };
}

export type MergeMode =
  /** Wipe the vault first. The only destructive option, and never the default. */
  | 'replace'
  /** Skip links already present; merge into same-named groups. */
  | 'merge'
  /** Add every group as new, duplicates and all. */
  | 'append';

export interface ImportSummary {
  groups: number;
  items: number;
  duplicates: number;
}

export async function importExport(
  doc: ExportDocument,
  mode: MergeMode,
): Promise<ImportSummary> {
  const drafts: DraftGroup[] = doc.groups.map((group) => ({
    name: group.name,
    items: group.items,
  }));

  if (mode === 'merge') {
    const { groups, preview } = await planImport(drafts);
    const result = await commitImport(groups);
    return { ...result, duplicates: preview.duplicates };
  }

  // 'replace' used to call clearAll() FIRST. If anything below then failed, the user was
  // left with a wiped vault and a partial import — destructive-before-write, the exact
  // inverse of the rule capture follows. The old groups are noted now and removed only
  // once the replacements are on disk.
  const doomed =
    mode === 'replace' ? (await readVault()).index.groups.map((group) => group.id) : [];

  // createGroup puts each new group at the top, so walking the file backwards leaves the
  // vault reading in the export's original order.
  let items = 0;
  const written: string[] = [];
  for (const group of [...doc.groups].reverse()) {
    const meta = await createGroup(
      {
        name: group.name,
        color: isGroupColor(group.color) ? group.color : 'grey',
        kind: 'imported',
      },
      group.items,
    );
    written.push(meta.id);
    items += group.items.length;
  }

  if (mode === 'replace') {
    // Confirm every new group is really on disk before removing anything.
    const after = await readVault();
    const landed = new Set(after.index.groups.map((group) => group.id));
    if (!written.every((id) => landed.has(id))) {
      throw new Error(
        'The import could not be confirmed, so your existing vault was left untouched.',
      );
    }
    for (const id of doomed) await hardDeleteGroup(id);
  }

  return { groups: doc.groups.length, items, duplicates: 0 };
}

/** Filename with a sortable date stamp, so a folder of exports reads chronologically. */
export function exportFilename(now = Date.now()): string {
  return `tab-vault-${new Date(now).toISOString().slice(0, 10)}.json`;
}
