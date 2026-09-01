import { useState } from 'react';
import { GROUP_COLORS, type GroupColor, type GroupMeta, type Item } from '@/storage/schema';
import { ItemRow } from '../components/ItemRow';
import { IconChevron, IconLock, IconRestore, IconTrash } from '../icons';
import { plural, timeAgo } from '../useVault';
import { useVirtualList } from '../useVirtualList';

interface Props {
  group: GroupMeta;
  items: Item[];
  selected: Set<string>;
  onToggleItem: (groupId: string, itemId: string) => void;
  onToggleAll: (groupId: string, itemIds: string[], select: boolean) => void;
  onOpenItem: (groupId: string, item: Item) => void;
  onDeleteItem: (groupId: string, itemId: string) => void;
  onRestore: (groupId: string, newWindow: boolean) => void;
  onRename: (groupId: string, name: string) => void;
  onRecolor: (groupId: string, color: GroupColor) => void;
  onToggleLock: (group: GroupMeta) => void;
  onCollapse: (group: GroupMeta) => void;
  onDelete: (group: GroupMeta) => void;
}

export function GroupCard({
  group,
  items,
  selected,
  onToggleItem,
  onToggleAll,
  onOpenItem,
  onDeleteItem,
  onRestore,
  onRename,
  onRecolor,
  onToggleLock,
  onCollapse,
  onDelete,
}: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(group.name);
  const [pickingColor, setPickingColor] = useState(false);

  // Must match --item-h in components.css; the windowing arithmetic depends on it.
  const rows = useVirtualList({ count: items.length, rowHeight: 44 });

  const selectedHere = items.filter((item) => selected.has(item.id)).length;
  const allSelected = items.length > 0 && selectedHere === items.length;

  const commitRename = () => {
    setEditing(false);
    const next = draft.trim();
    if (next && next !== group.name) onRename(group.id, next);
    else setDraft(group.name);
  };

  return (
    <section className="card">
      <header className="card-head">
        <button
          type="button"
          className="btn btn-ghost btn-sm card-collapse"
          aria-label={group.collapsed ? 'Expand group' : 'Collapse group'}
          onClick={() => onCollapse(group)}
        >
          <IconChevron size={14} className={group.collapsed ? '' : 'rot90'} />
        </button>

        <button
          type="button"
          className={`dot dot-${group.color} card-dot`}
          title="Change colour"
          aria-label="Change group colour"
          onClick={() => setPickingColor((v) => !v)}
        />

        {editing ? (
          <input
            className="input card-rename"
            value={draft}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitRename();
              if (e.key === 'Escape') {
                setDraft(group.name);
                setEditing(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="card-name truncate"
            title="Click to rename"
            onClick={() => {
              setDraft(group.name);
              setEditing(true);
            }}
          >
            {group.name}
            {group.locked && <IconLock size={12} className="card-locked" />}
          </button>
        )}

        <span className="card-meta faint">
          {plural(group.count, 'link')}
          {group.updatedAt > 0 && ` · ${timeAgo(group.updatedAt)}`}
        </span>

        {/* Restore is the whole point of the app, so it never hides behind a hover. */}
        <button
          type="button"
          className="btn btn-sm card-restore"
          onClick={() => onRestore(group.id, false)}
          title="Reopen these tabs here"
        >
          <IconRestore size={13} />
          Restore
        </button>

        <div className="card-tools">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => onRestore(group.id, true)}
            title="Reopen in a new window"
          >
            New window
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => onToggleLock(group)}
            title={group.locked ? 'Unlock this group' : 'Lock to prevent deletion'}
            aria-label={group.locked ? 'Unlock this group' : 'Lock this group'}
          >
            <IconLock size={13} />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm btn-danger"
            onClick={() => onDelete(group)}
            disabled={group.locked}
            title={group.locked ? 'Unlock this group first' : 'Move group to trash'}
            aria-label="Move group to trash"
          >
            <IconTrash size={13} />
          </button>
        </div>
      </header>

      {pickingColor && (
        <div className="card-colors">
          {GROUP_COLORS.map((color) => (
            <button
              key={color}
              type="button"
              className={`dot dot-${color} swatch${color === group.color ? ' is-active' : ''}`}
              title={color}
              aria-label={color}
              onClick={() => {
                onRecolor(group.id, color);
                setPickingColor(false);
              }}
            />
          ))}
        </div>
      )}

      {!group.collapsed && (
        <div className="card-body">
          {items.length === 0 ? (
            <p className="card-empty faint">This group is empty.</p>
          ) : (
            <>
              <label className="card-selectall faint">
                <input
                  type="checkbox"
                  checked={allSelected}
                  ref={(el) => {
                    // Partial selection reads as indeterminate, not unchecked — the
                    // box should never claim nothing is selected when something is.
                    if (el) el.indeterminate = selectedHere > 0 && !allSelected;
                  }}
                  onChange={() =>
                    onToggleAll(
                      group.id,
                      items.map((i) => i.id),
                      !allSelected,
                    )
                  }
                />
                {selectedHere > 0 ? `${selectedHere} selected` : 'Select all'}
              </label>

              {/*
                Only the rows on screen are rendered. A group with a thousand links used to
                mount a thousand rows and a thousand favicon slots at once.
              */}
              <div className="card-rows" ref={rows.ref}>
                {rows.window.padTop > 0 && <div style={{ height: rows.window.padTop }} />}
                {items.slice(rows.window.start, rows.window.end).map((item) => (
                  <ItemRow
                    key={item.id}
                    item={item}
                    selected={selected.has(item.id)}
                    onSelect={() => onToggleItem(group.id, item.id)}
                    onOpen={(it) => onOpenItem(group.id, it)}
                    onDelete={(id) => onDeleteItem(group.id, id)}
                  />
                ))}
                {rows.window.padBottom > 0 && <div style={{ height: rows.window.padBottom }} />}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
