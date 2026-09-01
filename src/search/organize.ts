import type { Item } from '@/storage/schema';

/**
 * Ways of looking at a vault that has outgrown a flat list.
 *
 * A few dozen groups is browsable. A few hundred is not, and that is the size this tool is
 * built for. Everything here is DERIVED — computed from items the user already has, never
 * stored — so these views can change without a migration and can never disagree with the
 * shards.
 */

const DAY_MS = 86_400_000;

/** When a link was last given any attention at all. */
export function lastTouched(item: Item): number {
  return Math.max(item.addedAt, item.lastOpenedAt ?? 0);
}

export type StalenessTier = 'fresh' | 'recent' | 'ageing' | 'stale';

export interface TierRule {
  id: StalenessTier;
  label: string;
  /** Upper bound in days, exclusive. `Infinity` for the last tier. */
  maxDays: number;
}

/**
 * `lastOpenedAt` was recorded from the beginning and never used for anything.
 *
 * It is the most useful signal in the vault: hundreds of saved tabs are not a filing problem
 * so much as a graveyard, and the only question worth asking is which of them anyone has
 * actually returned to.
 */
export const TIERS: readonly TierRule[] = [
  { id: 'fresh', label: 'This week', maxDays: 7 },
  { id: 'recent', label: 'This month', maxDays: 30 },
  { id: 'ageing', label: 'Older than a month', maxDays: 90 },
  { id: 'stale', label: 'Untouched for 90+ days', maxDays: Infinity },
] as const;

export function tierFor(item: Item, now = Date.now()): StalenessTier {
  const touched = lastTouched(item);
  // A link with no timestamp at all is old by default; claiming it is fresh would be a lie
  // that hides it from exactly the review it needs.
  if (!touched) return 'stale';

  const days = (now - touched) / DAY_MS;
  for (const tier of TIERS) {
    if (days < tier.maxDays) return tier.id;
  }
  return 'stale';
}

export interface TierBucket {
  tier: TierRule;
  items: Item[];
}

/** Groups items by how long they have gone untouched, freshest first. Empty tiers are kept. */
export function bucketByStaleness(items: Item[], now = Date.now()): TierBucket[] {
  const byTier = new Map<StalenessTier, Item[]>(TIERS.map((tier) => [tier.id, []]));
  for (const item of items) byTier.get(tierFor(item, now))!.push(item);

  return TIERS.map((tier) => ({
    tier,
    items: (byTier.get(tier.id) ?? []).sort((a, b) => lastTouched(b) - lastTouched(a)),
  }));
}

/**
 * The registrable-ish domain for a URL.
 *
 * Deliberately not a full public-suffix implementation — shipping one would mean bundling
 * the PSL for a grouping heuristic. Stripping `www.` and keeping the last two labels is
 * right for the overwhelming majority of what people save, and being wrong about
 * `foo.co.uk` costs a slightly odd cluster label, nothing more.
 */
export function domainOf(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    const parts = host.split('.');
    return parts.length > 2 ? parts.slice(-2).join('.') : host;
  } catch {
    return '';
  }
}

export interface DomainCluster {
  domain: string;
  items: Item[];
}

/**
 * Clusters by site, biggest first.
 *
 * A secondary view, never a replacement for the groups the user made themselves: this is for
 * answering "how many of these 400 links are just Stack Overflow tabs I never closed".
 * Domains with fewer than `minSize` links are left out rather than producing a long tail of
 * one-item clusters.
 */
export function clusterByDomain(items: Item[], minSize = 2): DomainCluster[] {
  const byDomain = new Map<string, Item[]>();
  for (const item of items) {
    const domain = domainOf(item.url);
    if (!domain) continue;
    const list = byDomain.get(domain);
    if (list) list.push(item);
    else byDomain.set(domain, [item]);
  }

  return [...byDomain.entries()]
    .filter(([, list]) => list.length >= minSize)
    .map(([domain, list]) => ({ domain, items: list }))
    .sort((a, b) => b.items.length - a.items.length || a.domain.localeCompare(b.domain));
}

export interface GroupSuggestion {
  groupId: string;
  groupName: string;
  /** How many of the incoming links share a domain with this group. */
  overlap: number;
}

/**
 * Suggests where a capture should go, by domain overlap with existing groups.
 *
 * Every save minting a brand new "12 tabs · 3 Feb" group is how a vault reaches two hundred
 * groups that nobody can navigate. If a group already holds links from the same sites, it is
 * probably the right home.
 */
export function suggestGroup(
  incoming: Item[],
  existing: { id: string; name: string; items: Item[] }[],
  minOverlap = 2,
): GroupSuggestion | null {
  const wanted = new Set(incoming.map((item) => domainOf(item.url)).filter(Boolean));
  if (wanted.size === 0) return null;

  let best: GroupSuggestion | null = null;
  for (const group of existing) {
    const domains = new Set(group.items.map((item) => domainOf(item.url)).filter(Boolean));
    let overlap = 0;
    for (const domain of wanted) if (domains.has(domain)) overlap += 1;

    if (overlap >= minOverlap && (!best || overlap > best.overlap)) {
      best = { groupId: group.id, groupName: group.name, overlap };
    }
  }

  return best;
}

export interface VaultStats {
  total: number;
  stale: number;
  /** Distinct sites, which is a better sense of breadth than the raw link count. */
  domains: number;
  /** The single biggest domain cluster, when one stands out. */
  topDomain: { domain: string; count: number } | null;
}

export function summarize(items: Item[], now = Date.now()): VaultStats {
  const domains = new Map<string, number>();
  let stale = 0;

  for (const item of items) {
    if (tierFor(item, now) === 'stale') stale += 1;
    const domain = domainOf(item.url);
    if (domain) domains.set(domain, (domains.get(domain) ?? 0) + 1);
  }

  let topDomain: VaultStats['topDomain'] = null;
  for (const [domain, count] of domains) {
    if (!topDomain || count > topDomain.count) topDomain = { domain, count };
  }

  return { total: items.length, stale, domains: domains.size, topDomain };
}
