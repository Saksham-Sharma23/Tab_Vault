import { useCallback, useEffect, useState } from 'react';
import { isError, sendMessage } from '@/background/messages';
import type { CaptureResult } from '@/background/capture';
import type { SaveAction } from '@/storage/schema';
import { NativeGroups } from '../components/NativeGroups';
import { SaveActionPicker } from '../components/SaveActionPicker';
import { IconExternal, IconLayers, IconPanel, IconRestore, IconSave, IconSearch } from '../icons';
import { plural, useOpenTabCount, useThemeSync, useVaultIndex } from '../useVault';

export function Popup() {
  // Index only: the popup lists group names and counts, and never needs a shard.
  const { groups, settings, totalItems, loading } = useVaultIndex();
  const openTabs = useOpenTabCount();
  useThemeSync(settings.theme, loading);

  // Seeded from the stored default, then remembered for the life of this popup so a
  // deliberate one-off choice is not undone by the next click.
  const [action, setAction] = useState<SaveAction | null>(null);
  const chosen = action ?? settings.defaultSaveAction;

  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CaptureResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /** The scopes reachable from the popup all take no extra argument. */
  type SimpleScope = 'window' | 'all-windows' | 'current-tab' | 'highlighted';

  const run = useCallback(
    async (scope: SimpleScope) => {
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        const response = await sendMessage({ type: 'capture', request: { scope, action: chosen } });
        if (isError(response)) {
          setError(response.error);
        } else if (response.type === 'capture-result') {
          setResult(response.result);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [chosen],
  );

  const undo = useCallback(async () => {
    if (!result) return;
    setBusy(true);
    try {
      const response = await sendMessage({ type: 'undo-capture', result });
      // Anything that could not be reopened is named, not swallowed — the link is still in
      // the vault, but the user needs to know the tab did not come back.
      if (response.type === 'undone' && response.reopenFailed.length > 0) {
        setError(
          `${plural(response.reopenFailed.length, 'tab')} could not be reopened. They are still saved in the vault.`,
        );
      }
      setResult(null);
    } finally {
      setBusy(false);
    }
  }, [result]);

  const openDashboard = useCallback(async (hash = '') => {
    await chrome.tabs.create({ url: chrome.runtime.getURL(`src/ui/dashboard/index.html${hash}`) });
    window.close();
  }, []);

  const openSidePanel = useCallback(async () => {
    // This click is the user gesture sidePanel.open() requires. It cannot be done from
    // the service worker on its own, and action.onClicked never fires while a popup
    // is set, so the popup is the natural place for it.
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.windowId !== undefined) await chrome.sidePanel.open({ windowId: tab.windowId });
    window.close();
  }, []);

  const recent = groups.slice(0, 3);

  return (
    <div className="popup">
      <header className="pop-head">
        <div className="pop-brand">
          <IconLayers size={15} />
          Tab Vault
        </div>
        <div className="pop-stats faint">
          {openTabs !== null && <span>{plural(openTabs, 'tab')} open</span>}
          <span> · {plural(totalItems, 'link')} saved</span>
        </div>
      </header>

      {result ? (
        <CaptureSummary result={result} busy={busy} onUndo={undo} onDone={() => setResult(null)} />
      ) : (
        <>
          <SaveActionPicker value={chosen} onChange={setAction} />

          <div className="pop-actions">
            <button
              type="button"
              className="btn btn-primary pop-primary"
              disabled={busy}
              onClick={() => void run('window')}
            >
              <IconSave size={15} />
              Save all tabs in this window
            </button>

            <div className="pop-secondary">
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void run('current-tab')}
              >
                This tab
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void run('all-windows')}
              >
                All windows
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => void run('highlighted')}
                title="Save the tabs you have highlighted (ctrl-click or shift-click in the tab strip)"
              >
                Selected
              </button>
            </div>
          </div>

          {error && <p className="pop-error">{error}</p>}

          {/* Groups you already made in the tab strip, one click from the vault. */}
          <NativeGroups
            saveAction={chosen}
            onResult={(message, danger) => {
              // Only one of the two is ever current; leaving the other up would show a stale
              // success line beside a fresh failure.
              if (danger) {
                setError(message);
                setNotice(null);
              } else {
                setNotice(message);
                setError(null);
              }
            }}
          />

          {notice && <p className="pop-notice">{notice}</p>}

          {recent.length > 0 && (
            <section className="pop-recent">
              <h2 className="pop-h2 faint">Recent groups</h2>
              {recent.map((group) => (
                <div key={group.id} className="pop-group">
                  <span className={`dot dot-${group.color}`} />
                  <button
                    type="button"
                    className="pop-group-name truncate"
                    onClick={() => void openDashboard(`#g=${group.id}`)}
                    title={group.name}
                  >
                    {group.name}
                  </button>
                  <span className="faint pop-count">{group.count}</span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    title="Reopen these tabs"
                    aria-label={`Restore ${group.name}`}
                    disabled={busy}
                    onClick={() =>
                      void sendMessage({
                        type: 'restore-group',
                        groupId: group.id,
                        newWindow: false,
                      }).then((response) => {
                        if (isError(response)) setError(response.error);
                        else if (response.type === 'restored') {
                          const { opened, failed } = response.report;
                          setNotice(
                            failed.length > 0
                              ? `Reopened ${opened}; ${failed.length} could not be opened`
                              : `Reopened ${plural(opened, 'tab')}`,
                          );
                        }
                      })
                    }
                  >
                    <IconRestore size={14} />
                  </button>
                </div>
              ))}
            </section>
          )}
        </>
      )}

      <footer className="pop-foot">
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void openDashboard()}>
          <IconExternal size={13} />
          Dashboard
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void openSidePanel()}>
          <IconPanel size={13} />
          Side panel
        </button>
        <span className="spacer" />
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => void openDashboard('#search')}
        >
          <IconSearch size={13} />
          Search
        </button>
      </footer>
    </div>
  );
}

function CaptureSummary({
  result,
  busy,
  onUndo,
  onDone,
}: {
  result: CaptureResult;
  busy: boolean;
  onUndo: () => void;
  onDone: () => void;
}) {
  // Give the user a moment to read the summary, then get out of the way.
  useEffect(() => {
    const timer = setTimeout(onDone, 8000);
    return () => clearTimeout(timer);
  }, [onDone]);

  const { outcome } = result;
  const detail: string[] = [];
  if (outcome.closed > 0) detail.push(`${plural(outcome.closed, 'tab')} closed`);
  if (outcome.suspended > 0) detail.push(`${outcome.suspended} suspended`);
  // Reported rather than swallowed: Chrome will not discard a window's active tab.
  if (outcome.skipped > 0) detail.push(`${outcome.skipped} left active`);
  if (result.duplicates > 0) detail.push(`${result.duplicates} already saved`);
  if (result.filtered > 0) detail.push(`${result.filtered} skipped by filters`);

  return (
    <div className="pop-result">
      <div className="pop-result-head">
        <span className="pop-check">✓</span>
        <div>
          <strong>{plural(result.saved, 'link')} saved</strong>
          <div className="faint truncate">to {result.groupName}</div>
        </div>
      </div>

      {detail.length > 0 && <p className="pop-detail muted">{detail.join(' · ')}</p>}

      {/*
        Tabs left open because their link could not be confirmed on disk. Never silent: the
        whole promise of the tool is that a closed tab is a saved tab, so the exception has
        to be visible.
      */}
      {result.keptOpen > 0 && (
        <p className="pop-detail pop-kept">
          {plural(result.keptOpen, 'tab')} left open — their links could not be confirmed saved.
        </p>
      )}

      <div className="row">
        <button type="button" className="btn" disabled={busy} onClick={onUndo}>
          Undo
        </button>
        <button type="button" className="btn btn-primary" disabled={busy} onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}
