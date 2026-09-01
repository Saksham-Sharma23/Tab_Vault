import { vi } from 'vitest';

/**
 * An in-memory `chrome` stub.
 *
 * Most logic in this project is pure and needs no stub, but the parts that actually move a
 * user's tabs are not pure, and those are precisely the parts that lost a user's session.
 * The tab model here is therefore deliberately faithful about one thing in particular:
 *
 *   `tabs.create` returns a tab whose navigation has NOT committed.
 *
 * That is true of the real API and it is the entire cause of the blank-tab bug — the old
 * restore path discarded tabs the instant `create` resolved, leaving them with no navigation
 * entry to reload from. A stub that pretended `create` returned a loaded tab would let that
 * bug pass its tests forever.
 */

export interface FakeTab {
  id: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  pinned: boolean;
  groupId: number;
  discarded: boolean;
  status: 'loading' | 'complete';
  /**
   * Whether a navigation entry exists yet. A tab discarded before this is true is the
   * blank, unloadable tab the user reported.
   */
  committed: boolean;
}

export interface FakeStorage {
  data: Record<string, unknown>;
  install(): void;
  reset(): void;
}

export interface FakeBrowser extends FakeStorage {
  tabs: Map<number, FakeTab>;
  groups: Map<number, { id: number; title: string; color: string }>;
  /** Tabs that ended up blank: discarded while their navigation had not committed. */
  brokenTabs(): FakeTab[];
  /** Drive a tab to `complete`, as a real navigation eventually would. */
  commit(tabId: number): void;
  /** Commit every pending tab. Models a browser that is keeping up. */
  commitAll(): void;
  /** Stop auto-committing, so a test can control timing itself. */
  autoCommit: boolean;
  /**
   * How long a created tab takes to commit its navigation.
   *
   * This must be a real timer, not a microtask. A navigation takes tens of milliseconds at
   * best, so any code that merely `await`s its way down a promise chain will still be racing
   * it. Committing on a microtask would let the discard-before-commit bug slip through every
   * test in this repo — the fake would be quietly kinder than the browser.
   */
  commitDelayMs: number;
  addTab(partial?: Partial<FakeTab>): FakeTab;
  calls: { discard: number[]; create: string[]; remove: number[] };
}

export function installFakeChrome(): FakeBrowser {
  let nextTabId = 1;
  let nextGroupId = 100;

  const listeners = {
    updated: new Set<(id: number, info: { status?: string }) => void>(),
    removed: new Set<(id: number) => void>(),
    created: new Set<(tab: FakeTab) => void>(),
  };

  const browser: FakeBrowser = {
    data: {},
    tabs: new Map(),
    groups: new Map(),
    autoCommit: true,
    commitDelayMs: 5,
    calls: { discard: [], create: [], remove: [] },

    brokenTabs() {
      return [...browser.tabs.values()].filter((tab) => tab.discarded && !tab.committed);
    },

    commit(tabId: number) {
      const tab = browser.tabs.get(tabId);
      if (!tab || tab.committed) return;
      tab.committed = true;
      tab.status = 'complete';
      for (const fn of listeners.updated) fn(tabId, { status: 'complete' });
    },

    commitAll() {
      for (const id of [...browser.tabs.keys()]) browser.commit(id);
    },

    addTab(partial: Partial<FakeTab> = {}) {
      const tab: FakeTab = {
        id: nextTabId++,
        windowId: 1,
        url: 'https://example.test/',
        title: 'Example',
        active: false,
        pinned: false,
        groupId: -1,
        discarded: false,
        status: 'complete',
        committed: true,
        ...partial,
      };
      browser.tabs.set(tab.id, tab);
      return tab;
    },

    install() {
      const get = vi.fn(async (keys?: string | string[] | null) => {
        if (keys == null) return structuredClone(browser.data);
        const wanted = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const key of wanted) {
          if (key in browser.data) out[key] = structuredClone(browser.data[key]);
        }
        return out;
      });

      const set = vi.fn(async (items: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(items)) {
          browser.data[key] = structuredClone(value);
        }
      });

      const remove = vi.fn(async (keys: string | string[]) => {
        for (const key of Array.isArray(keys) ? keys : [keys]) delete browser.data[key];
      });

      const asChromeTab = (tab: FakeTab) => ({ ...tab });

      vi.stubGlobal('chrome', {
        runtime: {
          getURL: (path: string) => `chrome-extension://fake/${path.replace(/^\//, '')}`,
          lastError: undefined,
        },

        storage: {
          local: { get, set, remove },
          onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
        },

        tabs: {
          TAB_ID_NONE: -1,

          create: vi.fn(async (props: { url?: string; active?: boolean; windowId?: number }) => {
            browser.calls.create.push(props.url ?? '');
            const tab = browser.addTab({
              url: props.url ?? 'about:blank',
              active: props.active === true,
              ...(props.windowId !== undefined && { windowId: props.windowId }),
              // The point of the whole stub: a freshly created tab has NOT committed.
              status: 'loading',
              committed: false,
            });
            for (const fn of listeners.created) fn(tab);
            // A real browser commits shortly afterwards, on a timer rather than a
            // microtask — see `commitDelayMs`.
            if (browser.autoCommit) {
              setTimeout(() => browser.commit(tab.id), browser.commitDelayMs);
            }
            return asChromeTab(tab);
          }),

          get: vi.fn(async (tabId: number) => {
            const tab = browser.tabs.get(tabId);
            if (!tab) throw new Error('No tab with id: ' + tabId);
            return asChromeTab(tab);
          }),

          query: vi.fn(async (info: Record<string, unknown>) => {
            return [...browser.tabs.values()]
              .filter((tab) => {
                if (info.groupId !== undefined && tab.groupId !== info.groupId) return false;
                if (info.active !== undefined && tab.active !== info.active) return false;
                if (info.pinned !== undefined && tab.pinned !== info.pinned) return false;
                if (info.windowId !== undefined && tab.windowId !== info.windowId) return false;
                if (info.discarded !== undefined && tab.discarded !== info.discarded) return false;
                return true;
              })
              .map(asChromeTab);
          }),

          remove: vi.fn(async (ids: number | number[]) => {
            for (const id of Array.isArray(ids) ? ids : [ids]) {
              browser.calls.remove.push(id);
              browser.tabs.delete(id);
              for (const fn of listeners.removed) fn(id);
            }
          }),

          discard: vi.fn(async (tabId: number) => {
            browser.calls.discard.push(tabId);
            const tab = browser.tabs.get(tabId);
            if (!tab) throw new Error('No tab with id: ' + tabId);
            if (tab.active) throw new Error('Cannot discard the active tab.');
            tab.discarded = true;
            // A tab discarded before committing loses its URL — it can never load.
            if (!tab.committed) tab.url = '';
            return asChromeTab(tab);
          }),

          group: vi.fn(async ({ tabIds }: { tabIds: number[] }) => {
            const id = nextGroupId++;
            browser.groups.set(id, { id, title: '', color: 'grey' });
            for (const tabId of tabIds) {
              const tab = browser.tabs.get(tabId);
              if (tab) tab.groupId = id;
            }
            return id;
          }),

          onUpdated: {
            addListener: (fn: (id: number, info: { status?: string }) => void) =>
              listeners.updated.add(fn),
            removeListener: (fn: (id: number, info: { status?: string }) => void) =>
              listeners.updated.delete(fn),
          },
          onRemoved: {
            addListener: (fn: (id: number) => void) => listeners.removed.add(fn),
            removeListener: (fn: (id: number) => void) => listeners.removed.delete(fn),
          },
          onCreated: {
            addListener: (fn: (tab: FakeTab) => void) => listeners.created.add(fn),
            removeListener: (fn: (tab: FakeTab) => void) => listeners.created.delete(fn),
          },
        },

        tabGroups: {
          TAB_GROUP_ID_NONE: -1,
          get: vi.fn(async (id: number) => {
            const group = browser.groups.get(id);
            if (!group) throw new Error('No group with id: ' + id);
            return { ...group };
          }),
          query: vi.fn(async () => [...browser.groups.values()].map((g) => ({ ...g }))),
          update: vi.fn(async (id: number, props: { title?: string; color?: string }) => {
            const group = browser.groups.get(id);
            if (!group) throw new Error('No group with id: ' + id);
            Object.assign(group, props);
            return { ...group };
          }),
        },

        windows: {
          create: vi.fn(async () => ({ id: 900 + browser.tabs.size })),
          update: vi.fn(async () => undefined),
          getCurrent: vi.fn(async () => ({ id: 1 })),
        },
      });
    },

    reset() {
      browser.data = {};
      browser.tabs.clear();
      browser.groups.clear();
      browser.autoCommit = true;
      browser.commitDelayMs = 5;
      browser.calls = { discard: [], create: [], remove: [] };
      listeners.updated.clear();
      listeners.removed.clear();
      listeners.created.clear();
      nextTabId = 1;
      nextGroupId = 100;
    },
  };

  return browser;
}
