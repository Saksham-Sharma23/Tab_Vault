import { readVault } from '@/storage/repo';
import { buildDocs, searchItems, type SearchDoc } from '@/search/query';

/**
 * The whole vault, flattened for search.
 *
 * This is a cache of *derived* data, not authoritative state, which is why it may live
 * in service-worker module scope while stored state may not: the worker is torn down
 * after ~30s idle, so the cache dies young by construction, and a stale entry costs an
 * omnibox suggestion rather than a lost link. Storage changes drop it immediately.
 */
let docsCache: SearchDoc[] | null = null;

/**
 * The load currently in flight, if any.
 *
 * `onInputChanged` fires on every keystroke. Without this, typing "react" right after a
 * storage change started five concurrent full-vault reads, each deserializing every shard.
 */
let inFlight: Promise<SearchDoc[]> | null = null;

export function invalidateSearchCache(): void {
  docsCache = null;
  inFlight = null;
}

async function docs(): Promise<SearchDoc[]> {
  if (docsCache) return docsCache;
  if (inFlight) return inFlight;

  inFlight = (async () => {
    const vault = await readVault();
    const built = buildDocs(vault.index.groups, vault.itemsByGroup);
    docsCache = built;
    return built;
  })().finally(() => {
    inFlight = null;
  });

  return inFlight;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function registerOmnibox(): void {
  chrome.omnibox.setDefaultSuggestion({
    description: 'Search your Tab Vault',
  });

  chrome.omnibox.onInputChanged.addListener((text, suggest) => {
    void docs().then((all) => {
      const hits = searchItems(all, text, { limit: 8 });
      suggest(
        hits.map((hit) => ({
          // The URL is the content because onInputEntered hands this string straight
          // back to us, and opening it is all we need to do.
          content: hit.item.url,
          description: `${escapeXml(hit.item.title)} <dim>— ${escapeXml(hit.groupName)}</dim>`,
        })),
      );
    });
  });

  chrome.omnibox.onInputEntered.addListener((text, disposition) => {
    // A suggestion hands back a URL; anything else is a half-typed query, which is
    // most usefully answered by opening the dashboard with that search applied.
    const url = /^https?:\/\//i.test(text)
      ? text
      : chrome.runtime.getURL(`src/ui/dashboard/index.html#q=${encodeURIComponent(text)}`);

    if (disposition === 'newBackgroundTab') {
      void chrome.tabs.create({ url, active: false });
    } else if (disposition === 'newForegroundTab') {
      void chrome.tabs.create({ url, active: true });
    } else {
      void chrome.tabs.update({ url });
    }
  });
}
