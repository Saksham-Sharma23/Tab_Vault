import { useMemo, useState } from 'react';
import type { Item } from '@/storage/schema';
import {
  bucketByStaleness,
  clusterByDomain,
  summarize,
  type StalenessTier,
} from '@/search/organize';
import { ItemRow } from '../components/ItemRow';
import { EmptyState } from '../components/common';
import { plural } from '../useVault';
import { useVirtualList } from '../useVirtualList';

interface Props {
  itemsByGroup: Map<string, Item[]>;
  groupNameFor: (itemId: string) => string | undefined;
  onOpen: (item: Item) => void;
  onDelete: (item: Item) => void;
}

type Lens = 'stale' | 'domains';

/**
 * The view for a vault that has got away from you.
 *
 * A few hundred saved links are not really a filing problem — they are a graveyard, and the
 * useful questions are "what have I never gone back to" and "how much of this is just one
 * site". Both are answered from data already stored (`lastOpenedAt` and the URL), so nothing
 * here needs a migration or can disagree with the shards.
 */
export function ReviewPanel({ itemsByGroup, groupNameFor, onOpen, onDelete }: Props) {
  const [lens, setLens] = useState<Lens>('stale');
  const [openTier, setOpenTier] = useState<StalenessTier>('stale');

  const all = useMemo(() => [...itemsByGroup.values()].flat(), [itemsByGroup]);
  const stats = useMemo(() => summarize(all), [all]);
  const buckets = useMemo(() => bucketByStaleness(all), [all]);
  const clusters = useMemo(() => clusterByDomain(all, 3), [all]);

  const shown = useMemo(
    () => buckets.find((bucket) => bucket.tier.id === openTier)?.items ?? [],
    [buckets, openTier],
  );
  const rows = useVirtualList({ count: shown.length, rowHeight: 44 });

  if (all.length === 0) {
    return (
      <EmptyState title="Nothing to review yet">
        Once you have saved a few sessions, this is where you find the links you never went
        back to.
      </EmptyState>
    );
  }

  return (
    <div className="panel">
      <div className="panel-head">
        <div>
          <h2 className="panel-h panel-h-first">Review</h2>
          <p className="faint panel-sub">
            {plural(stats.total, 'link')} across {plural(stats.domains, 'site')}
            {stats.stale > 0 && ` · ${stats.stale} untouched for 90+ days`}
            {stats.topDomain && ` · mostly ${stats.topDomain.domain}`}
          </p>
        </div>
      </div>

      <div className="lens-tabs">
        <button
          type="button"
          className={`btn btn-sm${lens === 'stale' ? ' is-active' : ''}`}
          onClick={() => setLens('stale')}
        >
          By age
        </button>
        <button
          type="button"
          className={`btn btn-sm${lens === 'domains' ? ' is-active' : ''}`}
          onClick={() => setLens('domains')}
        >
          By site
        </button>
      </div>

      {lens === 'stale' ? (
        <>
          <div className="tier-tabs">
            {buckets.map(({ tier, items }) => (
              <button
                key={tier.id}
                type="button"
                className={`tier${openTier === tier.id ? ' is-active' : ''}`}
                onClick={() => setOpenTier(tier.id)}
                disabled={items.length === 0}
              >
                <strong>{items.length}</strong>
                <span className="faint">{tier.label}</span>
              </button>
            ))}
          </div>

          {shown.length === 0 ? (
            <EmptyState title="Nothing in this band">
              Pick another band above to see what is in it.
            </EmptyState>
          ) : (
            <section className="card">
              <div className="card-rows" ref={rows.ref}>
                {rows.window.padTop > 0 && <div style={{ height: rows.window.padTop }} />}
                {shown.slice(rows.window.start, rows.window.end).map((item) => (
                  <ItemRow
                    key={item.id}
                    item={item}
                    groupName={groupNameFor(item.id)}
                    onOpen={onOpen}
                    onDelete={() => onDelete(item)}
                  />
                ))}
                {rows.window.padBottom > 0 && (
                  <div style={{ height: rows.window.padBottom }} />
                )}
              </div>
            </section>
          )}
        </>
      ) : clusters.length === 0 ? (
        <EmptyState title="No site stands out">
          Your links are spread thinly enough that grouping them by site would not tell you
          anything.
        </EmptyState>
      ) : (
        <section className="card">
          <div className="card-body">
            {clusters.map((cluster) => (
              <div key={cluster.domain} className="cluster-row">
                <span className="cluster-domain truncate">{cluster.domain}</span>
                <span className="cluster-bar" aria-hidden="true">
                  <span
                    className="cluster-fill"
                    style={{
                      width: `${Math.round(
                        (cluster.items.length / (clusters[0]?.items.length || 1)) * 100,
                      )}%`,
                    }}
                  />
                </span>
                <span className="faint cluster-count">{cluster.items.length}</span>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
