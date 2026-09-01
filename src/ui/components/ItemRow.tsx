import type { Item } from '@/storage/schema';
import { faviconUrl, hostOf, timeAgo } from '../useVault';
import { IconTrash } from '../icons';

interface Props {
  item: Item;
  /** Undefined hides the checkbox entirely, for surfaces without bulk actions. */
  selected?: boolean;
  onSelect?: (id: string, additive: boolean) => void;
  onOpen: (item: Item) => void;
  onDelete?: (id: string) => void;
  /** Shown on search results, where the item's group is not otherwise visible. */
  groupName?: string;
  compact?: boolean;
}

export function ItemRow({
  item,
  selected,
  onSelect,
  onOpen,
  onDelete,
  groupName,
  compact,
}: Props) {
  return (
    <div className={`item${selected ? ' is-selected' : ''}${compact ? ' is-compact' : ''}`}>
      {onSelect && (
        <input
          type="checkbox"
          className="item-check"
          checked={selected ?? false}
          aria-label={`Select ${item.title}`}
          onChange={(e) =>
            onSelect(item.id, (e.nativeEvent as MouseEvent).shiftKey === true)
          }
        />
      )}

      <img
        className="favicon"
        src={faviconUrl(item.url)}
        alt=""
        // Thousands of rows means thousands of icon slots; let the browser skip the ones
        // that are not on screen.
        loading="lazy"
        decoding="async"
        // A missing icon should leave a gap, not a broken-image glyph.
        onError={(e) => {
          e.currentTarget.style.visibility = 'hidden';
        }}
      />

      <button
        type="button"
        className="item-main"
        onClick={() => onOpen(item)}
        title={item.url}
      >
        <span className="item-title truncate">{item.title}</span>
        <span className="item-meta faint truncate">
          {hostOf(item.url)}
          {groupName && <span className="item-group"> · {groupName}</span>}
          {!compact && item.addedAt > 0 && <span> · {timeAgo(item.addedAt)}</span>}
        </span>
      </button>

      {item.tags.length > 0 && (
        <span className="item-tags">
          {item.tags.slice(0, 3).map((tag) => (
            <span key={tag} className="tag">
              {tag}
            </span>
          ))}
        </span>
      )}

      {onDelete && (
        <button
          type="button"
          className="btn btn-ghost btn-sm item-del"
          title="Move to trash"
          aria-label={`Move ${item.title} to trash`}
          onClick={() => onDelete(item.id)}
        >
          <IconTrash size={14} />
        </button>
      )}
    </div>
  );
}
