import { useCallback, useEffect, useMemo, useState } from 'react';
import { readIndex, readVault, saveSettings, type VaultSnapshot } from '@/storage/repo';
import { defaultIndex, type Item, type Settings, type VaultIndex } from '@/storage/schema';
import { buildDocs, type SearchDoc } from '@/search/query';
import { readOpenGroups, type OpenGroup } from '@/ingest/tabGroups';
import { writeThemeMirror } from './theme';

const EMPTY: VaultSnapshot = { index: defaultIndex(), itemsByGroup: new Map() };

/**
 * Loads the index only — groups, their counts, and settings.
 *
 * The popup needs nothing else: it lists group names and counts, and the counts are already
 * denormalised onto the index. Using the full `useVault` there meant deserializing every
 * shard in the vault every time the toolbar icon was clicked, which at a few thousand links
 * is real work for a panel that shows three rows.
 */
export function useVaultIndex() {
  const [index, setIndex] = useState<VaultIndex>(defaultIndex());
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    let pending: ReturnType<typeof setTimeout> | undefined;

    const load = () =>
      void readIndex().then((next) => {
        if (!active) return;
        setIndex(next);
        setLoading(false);
      });

    load();

    const onChange = (_changes: unknown, area: string) => {
      if (area !== 'local') return;
      clearTimeout(pending);
      pending = setTimeout(load, 40);
    };

    chrome.storage.onChanged.addListener(onChange);
    return () => {
      active = false;
      clearTimeout(pending);
      chrome.storage.onChanged.removeListener(onChange);
    };
  }, []);

  const totalItems = useMemo(
    () => index.groups.reduce((sum, group) => sum + group.count, 0),
    [index],
  );

  return { groups: index.groups, settings: index.settings, totalItems, loading };
}

/**
 * Loads the vault and stays subscribed to storage changes.
 *
 * All three surfaces — popup, dashboard, side panel — can be open at once, and the
 * service worker writes behind all of them. Rather than each keeping its own copy,
 * every mutation goes to storage and comes back through this listener, so the panel
 * shows a capture the popup just made without either knowing about the other.
 */
export function useVault() {
  const [snapshot, setSnapshot] = useState<VaultSnapshot>(EMPTY);
  const [loading, setLoading] = useState(true);

  const reload = useCallback(async () => {
    const next = await readVault();
    setSnapshot(next);
    return next;
  }, []);

  useEffect(() => {
    let active = true;

    void readVault().then((next) => {
      if (!active) return;
      setSnapshot(next);
      setLoading(false);
    });

    // Coalesce bursts: a capture writes a shard and the index back to back, and an
    // import writes once per group. Re-reading on each would thrash a big vault.
    let pending: ReturnType<typeof setTimeout> | undefined;
    const onChange = (_changes: unknown, area: string) => {
      if (area !== 'local') return;
      clearTimeout(pending);
      pending = setTimeout(() => {
        void readVault().then((next) => {
          if (active) setSnapshot(next);
        });
      }, 40);
    };

    chrome.storage.onChanged.addListener(onChange);
    return () => {
      active = false;
      clearTimeout(pending);
      chrome.storage.onChanged.removeListener(onChange);
    };
  }, []);

  const updateSettings = useCallback(async (partial: Partial<Settings>) => {
    if (partial.theme) writeThemeMirror(partial.theme);
    await saveSettings(partial);
  }, []);

  const docs = useMemo<SearchDoc[]>(
    () => buildDocs(snapshot.index.groups, snapshot.itemsByGroup),
    [snapshot],
  );

  const totalItems = useMemo(
    () => snapshot.index.groups.reduce((sum, group) => sum + group.count, 0),
    [snapshot],
  );

  return {
    snapshot,
    groups: snapshot.index.groups,
    settings: snapshot.index.settings,
    itemsByGroup: snapshot.itemsByGroup,
    docs,
    totalItems,
    loading,
    reload,
    updateSettings,
  };
}

/** Keeps the pre-paint mirror in step when another surface changes the preference. */
export function useThemeSync(theme: Settings['theme'], loading: boolean): void {
  useEffect(() => {
    if (!loading) writeThemeMirror(theme);
  }, [theme, loading]);
}

/** Live count of open tabs, so the popup can lead with the number that hurts. */
export function useOpenTabCount(): number | null {
  const [count, setCount] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    const read = () => {
      void chrome.tabs.query({}).then((tabs) => {
        if (active) setCount(tabs.length);
      });
    };

    read();
    chrome.tabs.onCreated.addListener(read);
    chrome.tabs.onRemoved.addListener(read);
    return () => {
      active = false;
      chrome.tabs.onCreated.removeListener(read);
      chrome.tabs.onRemoved.removeListener(read);
    };
  }, []);

  return count;
}

/**
 * The Chrome tab groups open right now.
 *
 * Separate from the vault: these are live browser state, not saved data, so they are read
 * from the tabGroups API and refreshed on its events rather than from storage. Tab events
 * are watched too, because the tab count in a group changes without the group itself
 * firing an update.
 */
export function useNativeGroups(): OpenGroup[] {
  const [groups, setGroups] = useState<OpenGroup[]>([]);

  useEffect(() => {
    let active = true;
    let pending: ReturnType<typeof setTimeout> | undefined;

    const read = () => {
      clearTimeout(pending);
      // Dragging a tab into a group fires several events in a row; settle first.
      pending = setTimeout(() => {
        void readOpenGroups().then((next) => {
          if (active) setGroups(next);
        });
      }, 60);
    };

    read();

    const tabGroupEvents = [
      chrome.tabGroups.onCreated,
      chrome.tabGroups.onUpdated,
      chrome.tabGroups.onMoved,
      chrome.tabGroups.onRemoved,
    ];
    const tabEvents = [
      chrome.tabs.onCreated,
      chrome.tabs.onRemoved,
      chrome.tabs.onUpdated,
      chrome.tabs.onAttached,
      chrome.tabs.onDetached,
    ];

    for (const event of [...tabGroupEvents, ...tabEvents]) {
      event.addListener(read as never);
    }

    return () => {
      active = false;
      clearTimeout(pending);
      for (const event of [...tabGroupEvents, ...tabEvents]) {
        event.removeListener(read as never);
      }
    };
  }, []);

  return groups;
}

export function faviconUrl(pageUrl: string, size = 32): string {
  // chrome://<id>/_favicon/ serves the browser's own cached icon, so imported
  // bookmarks get one too and no favicon URL is ever stored or fetched.
  const url = new URL(chrome.runtime.getURL('/_favicon/'));
  url.searchParams.set('pageUrl', pageUrl);
  url.searchParams.set('size', String(size));
  return url.toString();
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export function timeAgo(ts: number): string {
  if (!ts) return '';
  const seconds = Math.floor((Date.now() - ts) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(months / 12)}y ago`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export type { Item };
