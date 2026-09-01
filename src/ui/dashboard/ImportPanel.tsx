import { useCallback, useEffect, useState } from 'react';
import { isError, sendMessage, type ImportSource } from '@/background/messages';
import type { ImportPreview } from '@/ingest/session';
import { IconImport } from '../icons';
import { plural } from '../useVault';

interface Props {
  onNotify: (message: string, danger?: boolean) => void;
  onDone: () => void;
}

const SOURCES: { id: ImportSource; title: string; blurb: string }[] = [
  {
    id: 'tab-groups',
    title: 'Your Chrome tab groups',
    blurb:
      'One vault group per tab group, keeping the name and colour you gave it. Ungrouped tabs are left alone.',
  },
  {
    id: 'bookmarks',
    title: 'Existing bookmarks',
    blurb:
      'Every bookmark folder becomes a group. Nesting is flattened into the group name, so nothing hides three levels down.',
  },
  {
    id: 'session',
    title: 'Tabs open right now',
    blurb:
      'One group per window. Nothing is closed — this only copies the links in, so you can decide what to do with them afterwards.',
  },
];

/**
 * First-run import.
 *
 * An empty vault looks broken, and the user already has years of links sitting in
 * bookmarks. Previewing before writing matters here: this is the one action that can
 * add thousands of items at once.
 */
export function ImportPanel({ onNotify, onDone }: Props) {
  const [previews, setPreviews] = useState<Partial<Record<ImportSource, ImportPreview>>>({});
  const [busy, setBusy] = useState<ImportSource | null>(null);

  const preview = useCallback(async (source: ImportSource) => {
    const response = await sendMessage({ type: 'preview-import', source });
    if (response.type === 'import-preview') {
      setPreviews((current) => ({ ...current, [source]: response.preview }));
    }
  }, []);

  useEffect(() => {
    for (const source of SOURCES) void preview(source.id);
  }, [preview]);

  const run = async (source: ImportSource) => {
    setBusy(source);
    try {
      const response = await sendMessage({ type: 'run-import', source });
      if (isError(response)) {
        onNotify(response.error, true);
      } else if (response.type === 'import-result') {
        const { result } = response;
        onNotify(
          `Imported ${plural(result.items, 'link')} into ${plural(result.groups, 'group')}` +
            (result.duplicates > 0 ? ` · ${result.duplicates} already saved` : ''),
        );
        onDone();
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="panel">
      <h2 className="panel-h panel-h-first">Bring in what you already have</h2>
      <p className="faint panel-sub">
        Nothing is written until you pick one, and importing twice never duplicates a link.
      </p>

      <div className="import-grid">
        {SOURCES.map(({ id, title, blurb }) => {
          const found = previews[id];
          const nothing = found?.totalItems === 0;

          return (
            <section key={id} className="import-card">
              <h3>{title}</h3>
              <p className="faint">{blurb}</p>

              <div className="import-stat">
                {found === undefined ? (
                  <span className="faint">Checking…</span>
                ) : nothing ? (
                  <span className="faint">
                    {found.duplicates > 0
                      ? `All ${found.duplicates} already in your vault`
                      : 'Nothing new to import'}
                  </span>
                ) : (
                  <>
                    <strong>{plural(found.totalItems, 'new link')}</strong>
                    <span className="faint">
                      {' '}
                      across {plural(found.groups.length, 'group')}
                      {found.duplicates > 0 && ` · ${found.duplicates} already saved`}
                    </span>
                  </>
                )}
              </div>

              <button
                type="button"
                className="btn btn-primary"
                disabled={busy !== null || found === undefined || nothing}
                onClick={() => void run(id)}
              >
                <IconImport size={14} />
                {busy === id ? 'Importing…' : 'Import'}
              </button>
            </section>
          );
        })}
      </div>

      <button type="button" className="btn btn-ghost" onClick={onDone}>
        Skip for now
      </button>
    </div>
  );
}
