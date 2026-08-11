import { useCallback, useEffect, useState } from 'react';
import {
  emptyTrashNow,
  readTrash,
  restoreTrashedGroup,
  restoreTrashedItem,
} from '@/storage/repo';
import { TRASH_TTL_DAYS, TRASH_TTL_MS, type Trash } from '@/storage/schema';
import { EmptyState, ConfirmDialog } from '../components/common';
import { ItemRow } from '../components/ItemRow';
import { IconRestore } from '../icons';
import { plural } from '../useVault';

/** Days left before an entry is purged, so "recoverable" has a visible deadline. */
function daysLeft(deletedAt: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((deletedAt + TRASH_TTL_MS - now) / 86_400_000));
}

export function TrashPanel({ onNotify }: { onNotify: (message: string) => void }) {
  const [trash, setTrash] = useState<Trash>({ groups: [], items: [] });
  const [confirmEmpty, setConfirmEmpty] = useState(false);

  const load = useCallback(() => {
    void readTrash().then(setTrash);
  }, []);

  useEffect(() => {
    load();
    const onChange = (_c: unknown, area: string) => {
      if (area === 'local') load();
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, [load]);

  const isEmpty = trash.groups.length === 0 && trash.items.length === 0;

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h2 className="panel-h panel-h-first">Trash</h2>
          <p className="faint panel-sub">
            Deleted groups and links stay here for {TRASH_TTL_DAYS} days, then go for good.
          </p>
        </div>
        {!isEmpty && (
          <button type="button" className="btn btn-danger btn-sm" onClick={() => setConfirmEmpty(true)}>
            Empty trash
          </button>
        )}
      </div>

      {isEmpty ? (
        <EmptyState title="Nothing in the trash">
          Groups and links you delete land here first, so a mis-click never costs you a link.
        </EmptyState>
      ) : (
        <>
          {trash.groups.map((entry) => (
            <section key={entry.meta.id} className="card">
              <header className="card-head">
                <span className={`dot dot-${entry.meta.color}`} />
                <span className="card-name truncate">{entry.meta.name}</span>
                <span className="card-meta faint">
                  {plural(entry.items.length, 'link')} · {daysLeft(entry.deletedAt)}d left
                </span>
                <div className="card-tools">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      void restoreTrashedGroup(entry.meta.id).then(() => {
                        onNotify(`Restored ${entry.meta.name}.`);
                      })
                    }
                  >
                    <IconRestore size={13} />
                    Restore group
                  </button>
                </div>
              </header>
            </section>
          ))}

          {trash.items.length > 0 && (
            <section className="card">
              <header className="card-head">
                <span className="card-name">Deleted links</span>
                <span className="card-meta faint">{plural(trash.items.length, 'link')}</span>
              </header>
              <div className="card-body">
                {trash.items.map((entry) => (
                  <div key={entry.item.id} className="trash-row">
                    <ItemRow
                      item={entry.item}
                      groupName={entry.groupName}
                      compact
                      onOpen={(item) => void chrome.tabs.create({ url: item.url })}
                    />
                    <span className="faint trash-days">{daysLeft(entry.deletedAt)}d</span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() =>
                        void restoreTrashedItem(entry.item.id).then(() => onNotify('Link restored.'))
                      }
                    >
                      Restore
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}

      {confirmEmpty && (
        <ConfirmDialog
          title="Empty the trash?"
          body={`${plural(trash.groups.length, 'group')} and ${plural(
            trash.items.length,
            'link',
          )} will be deleted permanently.`}
          confirmLabel="Empty trash"
          danger
          onCancel={() => setConfirmEmpty(false)}
          onConfirm={() => {
            setConfirmEmpty(false);
            void emptyTrashNow().then(() => onNotify('Trash emptied.'));
          }}
        />
      )}
    </div>
  );
}
