/**
 * Write serialization.
 *
 * Every mutation in repo.ts is a read-modify-write against chrome.storage.local with an
 * `await` between the read and the write. Without a lock, two concurrent writers both read
 * the same state, both mutate their own copy, and the second `set` silently discards the
 * first one's change. When the state in question is the group index, "discards the first
 * one's change" means a whole group vanishes while its `tv:g:<id>` shard stays on disk,
 * orphaned and invisible — which is exactly how a vault loses groups nobody deleted.
 *
 * Two layers, because there are two kinds of concurrency here:
 *
 *  - `withLock` serializes within one JavaScript context (the service worker, or one
 *    extension page). This is the common case and it is cheap.
 *  - `withStorageLock` additionally serializes *across* contexts via a lease key, for the
 *    windows where a page still writes directly.
 *
 * The real fix for cross-context writes is to route them through the service worker so
 * there is only ever one writer; the storage lease is the backstop for anything that has
 * not been routed yet.
 */

const LOCK_KEY = 'tv:lock';

/** How long a holder may keep the lease before others assume it died mid-write. */
const LEASE_MS = 5_000;

/** Give up rather than hang forever if the lease never frees. */
const ACQUIRE_TIMEOUT_MS = 10_000;

const RETRY_MS = 25;

interface Lease {
  owner: string;
  expiresAt: number;
}

/**
 * Identifies this context for the duration of its life. A service worker restart or a page
 * reload produces a new id, which is what lets a stale lease be told apart from our own.
 */
const OWNER_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

let chain: Promise<unknown> = Promise.resolve();

/**
 * Runs `fn` after every previously queued task, serialized within this context.
 *
 * The chain is advanced with a swallowed rejection so one failed write cannot poison the
 * queue for everything behind it — the caller still sees the real error, because the
 * promise handed back is the un-swallowed one.
 */
export function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.catch(() => undefined);
  return run;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readLease(): Promise<Lease | null> {
  const bag = await chrome.storage.local.get(LOCK_KEY);
  const raw = bag[LOCK_KEY] as Partial<Lease> | undefined;
  if (!raw || typeof raw.owner !== 'string' || typeof raw.expiresAt !== 'number') return null;
  return { owner: raw.owner, expiresAt: raw.expiresAt };
}

/**
 * Takes the cross-context lease, waiting for an existing holder to finish or expire.
 *
 * chrome.storage has no compare-and-swap, so this writes then reads back to confirm it
 * actually won: if two contexts write the lease at the same moment the last writer wins,
 * and the read-back is what tells the loser to keep waiting.
 */
async function acquire(): Promise<boolean> {
  const deadline = Date.now() + ACQUIRE_TIMEOUT_MS;

  for (;;) {
    const now = Date.now();
    const held = await readLease();

    // A lease past its expiry belonged to a context that died mid-write. Taking it is the
    // only way forward; the alternative is a vault that never writes again.
    if (!held || held.expiresAt <= now || held.owner === OWNER_ID) {
      await chrome.storage.local.set({
        [LOCK_KEY]: { owner: OWNER_ID, expiresAt: now + LEASE_MS } satisfies Lease,
      });
      if ((await readLease())?.owner === OWNER_ID) return true;
    }

    if (Date.now() >= deadline) return false;
    await sleep(RETRY_MS);
  }
}

async function release(): Promise<void> {
  // Only ever drop our own lease. If it expired and someone else took it, theirs must stand.
  if ((await readLease())?.owner === OWNER_ID) {
    await chrome.storage.local.remove(LOCK_KEY);
  }
}

/**
 * Serializes across contexts as well as within this one.
 *
 * Failing to acquire is deliberately not fatal: a write that never happens is worse than a
 * write that races, and the in-context lock still holds. The timeout is long enough that
 * reaching it means something is genuinely wrong rather than merely busy.
 */
export async function withStorageLock<T>(fn: () => Promise<T>): Promise<T> {
  return withLock(async () => {
    const acquired = await acquire();
    try {
      return await fn();
    } finally {
      if (acquired) await release();
    }
  });
}

/** Clears a stuck lease. Only for the reconciler, which runs before anything else writes. */
export async function clearStaleLock(): Promise<void> {
  const held = await readLease();
  if (held && held.expiresAt <= Date.now()) {
    await chrome.storage.local.remove(LOCK_KEY);
  }
}

export const LOCK_STORAGE_KEY = LOCK_KEY;
