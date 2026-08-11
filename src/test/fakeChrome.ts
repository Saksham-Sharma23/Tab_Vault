import { vi } from 'vitest';

/**
 * A minimal in-memory `chrome.storage.local`.
 *
 * Most logic in this project is pure and needs no stub, but the two invariants most
 * worth protecting — that a group's denormalised count tracks its shard, and that
 * trash purges on the right boundary — only exist in the repo layer, which talks to
 * storage. Testing them for real beats testing around them.
 */
export interface FakeStorage {
  data: Record<string, unknown>;
  install(): void;
  reset(): void;
}

export function installFakeChrome(): FakeStorage {
  const store: FakeStorage = {
    data: {},

    install() {
      const get = vi.fn(async (keys?: string | string[] | null) => {
        if (keys == null) return structuredClone(store.data);
        const wanted = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const key of wanted) {
          if (key in store.data) out[key] = structuredClone(store.data[key]);
        }
        return out;
      });

      const set = vi.fn(async (items: Record<string, unknown>) => {
        for (const [key, value] of Object.entries(items)) {
          store.data[key] = structuredClone(value);
        }
      });

      const remove = vi.fn(async (keys: string | string[]) => {
        for (const key of Array.isArray(keys) ? keys : [keys]) delete store.data[key];
      });

      vi.stubGlobal('chrome', {
        storage: {
          local: { get, set, remove },
          onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
        },
      });
    },

    reset() {
      store.data = {};
    },
  };

  return store;
}
