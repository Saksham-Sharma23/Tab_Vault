import type { Item } from '@/storage/schema';

export interface SearchDoc {
  item: Item;
  groupId: string;
  groupName: string;
}

export interface SearchHit extends SearchDoc {
  score: number;
}

/**
 * Field weights, highest first. A title match is what the user almost always means;
 * a URL match is a fallback that should never outrank one.
 */
const SCORE = {
  titlePrefix: 100,
  tagExact: 90,
  titleWord: 80,
  tagPrefix: 70,
  titleAnywhere: 60,
  hostAnywhere: 45,
  urlAnywhere: 30,
  groupAnywhere: 20,
} as const;

const RECENCY_WINDOW_MS = 14 * 86_400_000;
const MAX_RECENCY_BONUS = 12;

export interface ParsedQuery {
  terms: string[];
  tags: string[];
  group?: string;
}

/**
 * Splits raw input into free text plus `tag:` and `group:` filters.
 *
 * The filters are worth the small amount of parsing: once a vault holds a few thousand
 * links, "everything I tagged rust" is a question plain text search answers badly.
 */
export function parseQuery(raw: string): ParsedQuery {
  const terms: string[] = [];
  const tags: string[] = [];
  let group: string | undefined;

  for (const token of raw.toLowerCase().trim().split(/\s+/).filter(Boolean)) {
    if (token.startsWith('tag:') && token.length > 4) {
      tags.push(token.slice(4));
    } else if (token.startsWith('group:') && token.length > 6) {
      group = token.slice(6);
    } else {
      terms.push(token);
    }
  }

  return { terms, tags, ...(group !== undefined && { group }) };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** Best score a single term can earn against one document, or 0 for no match. */
function scoreTerm(term: string, doc: SearchDoc, host: string): number {
  const title = doc.item.title.toLowerCase();
  const url = doc.item.url.toLowerCase();

  if (title.startsWith(term)) return SCORE.titlePrefix;
  if (doc.item.tags.some((tag) => tag === term)) return SCORE.tagExact;
  // A match at a word boundary reads as intentional; mid-word does not.
  if (new RegExp(`\\b${escapeRegExp(term)}`).test(title)) return SCORE.titleWord;
  if (doc.item.tags.some((tag) => tag.startsWith(term))) return SCORE.tagPrefix;
  if (title.includes(term)) return SCORE.titleAnywhere;
  if (host.includes(term)) return SCORE.hostAnywhere;
  if (url.includes(term)) return SCORE.urlAnywhere;
  if (doc.groupName.toLowerCase().includes(term)) return SCORE.groupAnywhere;
  return 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Recent things rank slightly higher, decaying to nothing over two weeks.
 *
 * Deliberately capped well below a single field match so recency only ever breaks ties
 * between comparable hits — it must not float a stale URL match above a fresh title match.
 */
function recencyBonus(item: Item, now: number): number {
  const touched = Math.max(item.addedAt, item.lastOpenedAt ?? 0);
  if (!touched) return 0;
  const age = now - touched;
  if (age < 0 || age > RECENCY_WINDOW_MS) return 0;
  return Math.round(MAX_RECENCY_BONUS * (1 - age / RECENCY_WINDOW_MS));
}

export interface SearchOptions {
  limit?: number;
  now?: number;
}

/**
 * Ranks documents against a query.
 *
 * Terms are AND-ed: every term must match some field, so adding a word always narrows
 * the result set. That is the behaviour people expect from a search box, and it is what
 * makes typing more useful than typing less.
 */
export function searchItems(
  docs: SearchDoc[],
  raw: string,
  options: SearchOptions = {},
): SearchHit[] {
  const { terms, tags, group } = parseQuery(raw);
  const limit = options.limit ?? 300;
  const now = options.now ?? Date.now();

  if (terms.length === 0 && tags.length === 0 && group === undefined) return [];

  const hits: SearchHit[] = [];

  for (const doc of docs) {
    if (tags.length > 0 && !tags.every((tag) => doc.item.tags.includes(tag))) continue;
    if (group !== undefined && !doc.groupName.toLowerCase().includes(group)) continue;

    const host = hostOf(doc.item.url);
    let score = 0;
    let matchedAll = true;

    for (const term of terms) {
      const termScore = scoreTerm(term, doc, host);
      if (termScore === 0) {
        matchedAll = false;
        break;
      }
      score += termScore;
    }
    if (!matchedAll) continue;

    // A filter-only query ("tag:rust") matches everything it selects; give those a
    // flat base so recency still orders them sensibly.
    if (terms.length === 0) score = 50;

    hits.push({ ...doc, score: score + recencyBonus(doc.item, now) });
  }

  hits.sort(
    (a, b) =>
      b.score - a.score ||
      (b.item.lastOpenedAt ?? b.item.addedAt) - (a.item.lastOpenedAt ?? a.item.addedAt) ||
      a.item.title.localeCompare(b.item.title),
  );

  return hits.slice(0, limit);
}

/** Flattens a loaded vault into the document list `searchItems` consumes. */
export function buildDocs(
  groups: { id: string; name: string }[],
  itemsByGroup: Map<string, Item[]>,
): SearchDoc[] {
  const docs: SearchDoc[] = [];
  for (const group of groups) {
    for (const item of itemsByGroup.get(group.id) ?? []) {
      docs.push({ item, groupId: group.id, groupName: group.name });
    }
  }
  return docs;
}
