import { useCallback, useEffect, useMemo, useState } from 'react';
import { sendMessage } from '@/background/messages';
import { searchItems } from '@/search/query';
import {
  createGroup,
  deleteGroup,
  deleteItems,
  moveItems,
  updateGroupMeta,
} from '@/storage/repo';
import type { GroupColor, GroupMeta, Item } from '@/storage/schema';
import { ConfirmDialog, EmptyState, Toast } from '../components/common';
import { ItemRow } from '../components/ItemRow';
import {
  IconImport,
  IconLayers,
  IconPlus,
  IconRestore,
  IconSearch,
  IconSettings,
  IconTrash,
} from '../icons';
import { plural, useThemeSync, useVault } from '../useVault';
import { clearLastRecovery, readLastRecovery, type RecoveryReport } from '@/storage/recover';
import { GroupCard } from './GroupCard';
import { ImportPanel } from './ImportPanel';
import { SettingsPanel } from './SettingsPanel';
import { TrashPanel } from './TrashPanel';
import { ReviewPanel } from './ReviewPanel';

type View = 'groups' | 'review' | 'trash' | 'settings' | 'import';

/** Reads the launch hash the popup and omnibox use to deep-link into a view. */
function readHash(): { view: View | null; query: string; groupId: string | null } {
  const hash = window.location.hash.slice(1);
  if (hash === 'welcome') return { view: 'import', query: '', groupId: null };
  if (hash === 'search') return { view: 'groups', query: '', groupId: null };
  if (hash.startsWith('q=')) {
    return { view: 'groups', query: decodeURIComponent(hash.slice(2)), groupId: null };
  }
  if (hash.startsWith('g=')) return { view: 'groups', query: '', groupId: hash.slice(2) };
  return { view: null, query: '', groupId: null };
}

export function Dashboard() {
  const { groups, settings, itemsByGroup, docs, totalItems, loading, updateSettings } = useVault();
  useThemeSync(settings.theme, loading);

  const launch = useMemo(readHash, []);
  const [view, setView] = useState<View>(launch.view ?? 'groups');
  const [query, setQuery] = useState(launch.query);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectionGroup, setSelectionGroup] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; danger?: boolean } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<GroupMeta | null>(null);
  const [confirmBulkOpen, setConfirmBulkOpen] = useState(false);
  const [recovery, setRecovery] = useState<RecoveryReport | null>(null);

  const notify = useCallback((message: string, danger?: boolean) => {
    setToast({ message, ...(danger !== undefined && { danger }) });
  }, []);

  // Focus the search box on "/" and on ctrl/cmd-F, the two things people already try.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA';
      if ((e.key === '/' && !typing) || ((e.ctrlKey || e.metaKey) && e.key === 'f')) {
        e.preventDefault();
        document.getElementById('tv-search')?.focus();
      }
      if (e.key === 'Escape' && typing) (target as HTMLInputElement).blur();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  /**
   * Surface a vault repair, once.
   *
   * The reconciler runs in the service worker before any page exists, so it leaves its
   * report in storage. A repair that recovered links has to be visible — the whole failure
   * it fixes is links going missing without anyone noticing.
   */
  useEffect(() => {
    let active = true;
    void readLastRecovery().then((stored) => {
      if (active && stored) setRecovery(stored.report);
    });
    return () => {
      active = false;
    };
  }, []);

  const dismissRecovery = useCallback(() => {
    setRecovery(null);
    void clearLastRecovery();
  }, []);

  useEffect(() => {
    if (launch.view === 'groups' && window.location.hash === '#search') {
      document.getElementById('tv-search')?.focus();
    }
  }, [launch.view]);

  const hits = useMemo(
    () => (query.trim() ? searchItems(docs, query, { limit: 300 }) : []),
    [docs, query],
  );

  /**
   * Selection is scoped to one group at a time. Bulk moves need a single source
   * group, and a cross-group selection would make "move to…" ambiguous.
   */
  const toggleItem = useCallback(
    (groupId: string, itemId: string) => {
      setSelectionGroup((current) => (current === groupId ? current : groupId));
      setSelected((current) => {
        const next = groupId === selectionGroup ? new Set(current) : new Set<string>();
        if (next.has(itemId)) next.delete(itemId);
        else next.add(itemId);
        return next;
      });
    },
    [selectionGroup],
  );

  const toggleAll = useCallback((groupId: string, itemIds: string[], select: boolean) => {
    setSelectionGroup(groupId);
    setSelected(select ? new Set(itemIds) : new Set());
  }, []);

  const clearSelection = useCallback(() => {
    setSelected(new Set());
    setSelectionGroup(null);
  }, []);

  const openItem = useCallback((groupId: string, item: Item) => {
    void sendMessage({ type: 'open-item', groupId, itemId: item.id });
  }, []);

  const restore = useCallback(
    (groupId: string, newWindow: boolean) => {
      void sendMessage({ type: 'restore-group', groupId, newWindow }).then((response) => {
        if (response.type === 'error') {
          notify(response.error, true);
          return;
        }
        if (response.type !== 'restored') return;

        // Failures are named, not swallowed. A restore that quietly opens 12 of 40 tabs and
        // reports "40" is how a user stops trusting the vault.
        const { opened, failed } = response.report;
        notify(
          failed.length > 0
            ? `Reopened ${opened}. ${plural(failed.length, 'link')} could not be opened — still saved in the vault.`
            : `Reopened ${plural(opened, 'tab')}.`,
          failed.length > 0,
        );
      });
    },
    [notify],
  );

  const bulkDelete = async () => {
    if (!selectionGroup) return;
    const count = selected.size;
    await deleteItems(selectionGroup, [...selected]);
    clearSelection();
    notify(`Moved ${plural(count, 'link')} to the trash.`);
  };

  const bulkMove = async (targetId: string) => {
    if (!selectionGroup || targetId === selectionGroup) return;
    const count = selected.size;
    await moveItems(selectionGroup, targetId, [...selected]);
    clearSelection();
    notify(`Moved ${plural(count, 'link')}.`);
  };

  /**
   * Opens the selection through the batched engine in the service worker.
   *
   * This used to send one `open-item` per link, which meant N tabs created active and
   * unthrottled, and N read-modify-writes against the same shard at once. Selecting a
   * hundred links and clicking Open was a reliable way to freeze the browser and lose
   * updates.
   */
  const bulkOpen = () => {
    if (!selectionGroup) return;
    const groupId = selectionGroup;
    const itemIds = [...selected];
    clearSelection();

    void sendMessage({ type: 'open-items', groupId, itemIds }).then((response) => {
      if (response.type === 'error') {
        notify(response.error, true);
        return;
      }
      if (response.type !== 'restored') return;
      const { opened, failed } = response.report;
      notify(
        failed.length > 0
          ? `Opened ${opened}. ${plural(failed.length, 'link')} could not be opened.`
          : `Opened ${plural(opened, 'tab')}.`,
        failed.length > 0,
      );
    });
  };

  /** Past this many, opening is enough of a commitment to be worth confirming. */
  const BULK_OPEN_CONFIRM_AT = 15;

  const visibleGroups = launch.groupId
    ? groups.filter((group) => group.id === launch.groupId)
    : groups;

  return (
    <div className="dash">
      <aside className="side">
        <div className="side-brand">
          <IconLayers size={17} />
          <span>Tab Vault</span>
        </div>

        <div className="side-search">
          <IconSearch size={14} className="side-search-icon" />
          <input
            id="tv-search"
            className="input side-search-input"
            placeholder="Search links…  ( / )"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              if (view !== 'groups') setView('groups');
            }}
          />
        </div>

        <nav className="side-nav">
          <NavButton active={view === 'groups'} onClick={() => setView('groups')} icon={<IconLayers size={14} />}>
            Groups
            <span className="side-count faint">{groups.length}</span>
          </NavButton>
          <NavButton active={view === 'review'} onClick={() => setView('review')} icon={<IconRestore size={14} />}>
            Review
          </NavButton>
          <NavButton active={view === 'import'} onClick={() => setView('import')} icon={<IconImport size={14} />}>
            Import
          </NavButton>
          <NavButton active={view === 'trash'} onClick={() => setView('trash')} icon={<IconTrash size={14} />}>
            Trash
          </NavButton>
          <NavButton active={view === 'settings'} onClick={() => setView('settings')} icon={<IconSettings size={14} />}>
            Settings
          </NavButton>
        </nav>

        <div className="side-foot faint">
          {plural(totalItems, 'link')} in {plural(groups.length, 'group')}
        </div>
      </aside>

      <main className="main">
        {view === 'groups' && query.trim() && (
          <SearchResults hits={hits} query={query} onOpen={openItem} onClear={() => setQuery('')} />
        )}

        {view === 'groups' && !query.trim() && (
          <>
            <div className="main-head">
              <h1 className="main-title">
                {launch.groupId ? visibleGroups[0]?.name ?? 'Group' : 'Your groups'}
              </h1>
              <span className="spacer" />
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  void createGroup({ name: 'New group' }).then(() => notify('Group created.'))
                }
              >
                <IconPlus size={13} />
                New group
              </button>
            </div>

            {groups.length === 0 ? (
              <EmptyState
                title="Nothing saved yet"
                action={
                  <button type="button" className="btn btn-primary" onClick={() => setView('import')}>
                    <IconImport size={14} />
                    Import what you have
                  </button>
                }
              >
                Click the toolbar icon and save your open tabs, or bring in the bookmarks you
                already have.
              </EmptyState>
            ) : (
              visibleGroups.map((group) => (
                <GroupCard
                  key={group.id}
                  group={group}
                  items={itemsByGroup.get(group.id) ?? []}
                  selected={selectionGroup === group.id ? selected : EMPTY_SET}
                  onToggleItem={toggleItem}
                  onToggleAll={toggleAll}
                  onOpenItem={openItem}
                  onDeleteItem={(groupId, itemId) => void deleteItems(groupId, [itemId])}
                  onRestore={restore}
                  onRename={(groupId, name) => void updateGroupMeta(groupId, { name })}
                  onRecolor={(groupId, color: GroupColor) =>
                    void updateGroupMeta(groupId, { color })
                  }
                  onToggleLock={(g) => void updateGroupMeta(g.id, { locked: !g.locked })}
                  onCollapse={(g) => void updateGroupMeta(g.id, { collapsed: !g.collapsed })}
                  onDelete={setConfirmDelete}
                />
              ))
            )}
          </>
        )}

        {view === 'review' && (
          <ReviewPanel
            itemsByGroup={itemsByGroup}
            groupNameFor={(itemId) => {
              for (const group of groups) {
                if ((itemsByGroup.get(group.id) ?? []).some((i) => i.id === itemId)) {
                  return group.name;
                }
              }
              return undefined;
            }}
            onOpen={(item) => {
              const owner = groups.find((group) =>
                (itemsByGroup.get(group.id) ?? []).some((i) => i.id === item.id),
              );
              if (owner) openItem(owner.id, item);
            }}
            onDelete={(item) => {
              const owner = groups.find((group) =>
                (itemsByGroup.get(group.id) ?? []).some((i) => i.id === item.id),
              );
              if (owner) void deleteItems(owner.id, [item.id]);
            }}
          />
        )}

        {view === 'import' && <ImportPanel onNotify={notify} onDone={() => setView('groups')} />}
        {view === 'trash' && <TrashPanel onNotify={notify} />}
        {view === 'settings' && (
          <SettingsPanel
            settings={settings}
            onChange={(partial) => void updateSettings(partial)}
            onNotify={notify}
          />
        )}
      </main>

      {selected.size > 0 && selectionGroup && (
        <div className="bulkbar">
          <strong>{plural(selected.size, 'link')} selected</strong>
          <span className="spacer" />
          <button
            type="button"
            className="btn btn-sm"
            onClick={() =>
              selected.size > BULK_OPEN_CONFIRM_AT ? setConfirmBulkOpen(true) : bulkOpen()
            }
          >
            Open
          </button>
          <select
            className="input bulk-move"
            value=""
            onChange={(e) => {
              if (e.target.value) void bulkMove(e.target.value);
            }}
          >
            <option value="">Move to…</option>
            {groups
              .filter((group) => group.id !== selectionGroup)
              .map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
          </select>
          <button type="button" className="btn btn-sm btn-danger" onClick={() => void bulkDelete()}>
            Delete
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={clearSelection}>
            Cancel
          </button>
        </div>
      )}

      {confirmBulkOpen && (
        <ConfirmDialog
          title={`Open ${plural(selected.size, 'tab')}?`}
          body="They open unloaded, so they cost very little until you click one."
          confirmLabel="Open them"
          onCancel={() => setConfirmBulkOpen(false)}
          onConfirm={() => {
            setConfirmBulkOpen(false);
            bulkOpen();
          }}
        />
      )}

      {confirmDelete && (
        <ConfirmDialog
          title={`Move "${confirmDelete.name}" to the trash?`}
          body={`Its ${plural(
            confirmDelete.count,
            'link',
          )} stay recoverable from the trash for 30 days.`}
          confirmLabel="Move to trash"
          danger
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => {
            const group = confirmDelete;
            setConfirmDelete(null);
            void deleteGroup(group.id).then((ok) => {
              notify(ok ? `Moved "${group.name}" to the trash.` : 'That group is locked.', !ok);
            });
          }}
        />
      )}

      {recovery && (
        <Toast
          message={
            recovery.recoveredItems > 0
              ? `Recovered ${plural(recovery.recoveredItems, 'link')} from ${plural(
                  recovery.orphanedShards,
                  'group',
                )} that had become invisible. They are at the top of your list, locked.`
              : 'Your vault was repaired: some group counts were out of step and have been corrected.'
          }
          // 0 means it stays until dismissed. A silent recovery notice would defeat itself.
          timeout={0}
          onDismiss={dismissRecovery}
        />
      )}

      {toast && !recovery && (
        <Toast
          message={toast.message}
          {...(toast.danger !== undefined && { danger: toast.danger })}
          onDismiss={() => setToast(null)}
        />
      )}
    </div>
  );
}

/** Stable identity, so GroupCard does not see a new Set on every render. */
const EMPTY_SET: Set<string> = new Set();

function NavButton({
  active,
  onClick,
  icon,
  children,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <button type="button" className={`side-item${active ? ' is-active' : ''}`} onClick={onClick}>
      {icon}
      {children}
    </button>
  );
}

function SearchResults({
  hits,
  query,
  onOpen,
  onClear,
}: {
  hits: ReturnType<typeof searchItems>;
  query: string;
  onOpen: (groupId: string, item: Item) => void;
  onClear: () => void;
}) {
  return (
    <>
      <div className="main-head">
        <h1 className="main-title">
          {plural(hits.length, 'result')} for “{query}”
        </h1>
        <span className="spacer" />
        <button type="button" className="btn btn-sm" onClick={onClear}>
          Clear
        </button>
      </div>

      {hits.length === 0 ? (
        <EmptyState title="No matches">
          Try fewer words. You can also search <code>tag:reading</code> or{' '}
          <code>group:work</code>.
        </EmptyState>
      ) : (
        <section className="card">
          <div className="card-body">
            {hits.map((hit) => (
              <ItemRow
                key={`${hit.groupId}:${hit.item.id}`}
                item={hit.item}
                groupName={hit.groupName}
                onOpen={(item) => onOpen(hit.groupId, item)}
              />
            ))}
          </div>
        </section>
      )}
    </>
  );
}
