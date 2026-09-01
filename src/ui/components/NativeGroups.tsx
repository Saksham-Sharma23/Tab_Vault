import { useState } from 'react';
import { isError, sendMessage } from '@/background/messages';
import type { SaveAction } from '@/storage/schema';
import { IconSave } from '../icons';
import { plural, useNativeGroups } from '../useVault';

interface Props {
  saveAction: SaveAction;
  onResult: (message: string, danger?: boolean) => void;
  /** Cap the list so a browser full of groups cannot push the rest of the UI away. */
  limit?: number;
}

/**
 * The Chrome tab groups open right now, each one click from being filed away.
 *
 * Renders nothing when there are no groups — an empty "Tab groups" heading in the popup
 * would be pure noise for anyone who does not use them.
 */
export function NativeGroups({ saveAction, onResult, limit = 6 }: Props) {
  const groups = useNativeGroups();
  const [busy, setBusy] = useState<number | null>(null);

  if (groups.length === 0) return null;

  const save = async (groupId: number, name: string) => {
    setBusy(groupId);
    try {
      const response = await sendMessage({
        type: 'capture',
        request: { scope: 'group', action: saveAction, nativeGroupId: groupId },
      });
      if (isError(response)) {
        onResult(response.error, true);
      } else if (response.type === 'capture-result') {
        const { saved, duplicates } = response.result;
        onResult(
          saved > 0
            ? `Saved ${plural(saved, 'link')} from ${name}`
            : `${name} was already saved${duplicates > 0 ? '' : ' (nothing to save)'}`,
        );
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="native">
      <h2 className="native-h faint">Tab groups open now</h2>
      {groups.slice(0, limit).map((group) => (
        <div key={group.id} className="native-row">
          <span className={`dot dot-${group.color}`} />
          <span className="native-name truncate" title={group.displayName}>
            {group.displayName}
          </span>
          <span className="faint native-count">{group.tabCount}</span>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy !== null}
            onClick={() => void save(group.id, group.displayName)}
            title={
              saveAction === 'close'
                ? 'Save this group and close its tabs'
                : 'Save this group to the vault'
            }
          >
            <IconSave size={12} />
            Save
          </button>
        </div>
      ))}
      {groups.length > limit && (
        <p className="faint native-more">+{groups.length - limit} more — use Import for all</p>
      )}
    </section>
  );
}
