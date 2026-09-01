import { useCallback, useMemo, useState } from 'react';
import { isError, sendMessage } from '@/background/messages';
import { searchItems } from '@/search/query';
import { appendItems, createGroup, readIndex, updateGroupMeta } from '@/storage/repo';
import { newId, type Item } from '@/storage/schema';
import { normalizeUrl } from '@/tabs/dedupe';
import { EmptyState, Toast } from '../components/common';
import { ItemRow } from '../components/ItemRow';
import { NativeGroups } from '../components/NativeGroups';
import { IconChevron, IconLayers, IconRestore, IconSave, IconSearch } from '../icons';
import { plural, useThemeSync, useVault } from '../useVault';

/**
 * The docked surface: search plus one-click capture, always visible while browsing.
 *
 * Deliberately narrower in scope than the dashboard — organising is a sit-down task,
 * whereas the panel exists for the two things you do mid-browse: file the page you are
 * on, and find something you filed earlier.
 */
export function SidePanel() {
  const { groups, settings, itemsByGroup, docs, totalItems, loading } = useVault();
  useThemeSync(settings.theme, loading);

  const [query, setQuery] = useState('');
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const hits = useMemo(
    () => (query.trim() ? searchItems(docs, query, { limit: 60 }) : []),
    [docs, query],
  );

  const saveCurrentTab = useCallback(async () => {
    setBusy(true);
    try {
      const response = await sendMessage({
        type: 'capture',
        request: { scope: 'current-tab', action: settings.defaultSaveAction },
      });
      if (isError(response)) setToast(response.error);
      else if (response.type === 'capture-result') {
        setToast(
          response.result.saved > 0
            ? `Saved to ${response.result.groupName}`
            : 'That link is already in your vault.',
        );
      }
    } finally {
      setBusy(false);
    }
  }, [settings.defaultSaveAction]);

  /** Drag a link from the page straight into a group. */
  const dropInto = useCallback(async (groupId: string, event: React.DragEvent) => {
    event.preventDefault();
    const url = event.dataTransfer.getData('text/uri-list') || event.dataTransfer.getData('text/plain');
    if (!url || !/^https?:\/\//i.test(url.trim())) {
      setToast('That did not look like a link.');
      return;
    }

    const index = await readIndex();
    const target = index.groups.find((g) => g.id === groupId);
    if (!target) return;

    const existing = itemsByGroup.get(groupId) ?? [];
    const key = normalizeUrl(url.trim());
    if (existing.some((item) => normalizeUrl(item.url) === key)) {
      setToast('Already in that group.');
      return;
    }

    const item: Item = {
      id: newId(),
      url: url.trim(),
      title: event.dataTransfer.getData('text/plain') || url.trim(),
      addedAt: Date.now(),
      tags: [],
      source: 'manual',
    };
    await appendItems(groupId, [item]);
    setToast(`Added to ${target.name}`);
  }, [itemsByGroup]);

  return (
    <div className="panelapp">
      <header className="sp-head">
        <div className="sp-brand">
          <IconLayers size={14} />
          Tab Vault
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => void sendMessage({ type: 'open-dashboard' })}
          title="Open the full dashboard"
        >
          Dashboard
        </button>
      </header>

      <div className="sp-actions">
        <button
          type="button"
          className="btn btn-primary sp-save"
          disabled={busy}
          onClick={() => void saveCurrentTab()}
        >
          <IconSave size={14} />
          Save this tab
        </button>
      </div>

      <div className="sp-search">
        <IconSearch size={13} className="side-search-icon" />
        <input
          className="input side-search-input"
          placeholder="Search…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <div className="sp-body">
        {!query.trim() && (
          <NativeGroups saveAction={settings.defaultSaveAction} onResult={setToast} limit={8} />
        )}

        {query.trim() ? (
          hits.length === 0 ? (
            <EmptyState title="No matches">Try fewer words.</EmptyState>
          ) : (
            hits.map((hit) => (
              <ItemRow
                key={`${hit.groupId}:${hit.item.id}`}
                item={hit.item}
                groupName={hit.groupName}
                compact
                onOpen={() =>
                  void sendMessage({
                    type: 'open-item',
                    groupId: hit.groupId,
                    itemId: hit.item.id,
                  })
                }
              />
            ))
          )
        ) : groups.length === 0 ? (
          <EmptyState
            title="Nothing saved yet"
            action={
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void sendMessage({ type: 'open-dashboard' })}
              >
                Get started
              </button>
            }
          >
            Save this tab above, or open the dashboard to import your bookmarks.
          </EmptyState>
        ) : (
          groups.map((group) => (
            <section
              key={group.id}
              className="sp-group"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => void dropInto(group.id, e)}
              title="Drop a link here to save it"
            >
              <header className="sp-group-head">
                <button
                  type="button"
                  className="btn btn-ghost btn-sm sp-collapse"
                  aria-label={group.collapsed ? 'Expand' : 'Collapse'}
                  onClick={() => void updateGroupMeta(group.id, { collapsed: !group.collapsed })}
                >
                  <IconChevron size={12} className={group.collapsed ? '' : 'rot90'} />
                </button>
                <span className={`dot dot-${group.color}`} />
                <span className="sp-group-name truncate">{group.name}</span>
                <span className="faint sp-count">{group.count}</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  title="Reopen these tabs"
                  aria-label={`Restore ${group.name}`}
                  onClick={() =>
                    void sendMessage({
                      type: 'restore-group',
                      groupId: group.id,
                      newWindow: false,
                    })
                  }
                >
                  <IconRestore size={13} />
                </button>
              </header>

              {!group.collapsed && (
                <div className="sp-group-body">
                  {(itemsByGroup.get(group.id) ?? []).slice(0, 40).map((item) => (
                    <ItemRow
                      key={item.id}
                      item={item}
                      compact
                      onOpen={() =>
                        void sendMessage({
                          type: 'open-item',
                          groupId: group.id,
                          itemId: item.id,
                        })
                      }
                    />
                  ))}
                  {group.count > 40 && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm sp-more"
                      onClick={() => void sendMessage({ type: 'open-dashboard' })}
                    >
                      +{group.count - 40} more in the dashboard
                    </button>
                  )}
                </div>
              )}
            </section>
          ))
        )}
      </div>

      <footer className="sp-foot faint">
        {plural(totalItems, 'link')} saved
        <span className="spacer" />
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => void createGroup({ name: 'New group' })}
        >
          New group
        </button>
      </footer>

      {toast && <Toast message={toast} onDismiss={() => setToast(null)} timeout={4000} />}
    </div>
  );
}
