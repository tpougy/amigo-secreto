// Single-worker lock (icWorker). An optimization against duplicate work, not a
// correctness guarantee: exactly-once comes from the deterministic step ids.
import type { Timers } from "./executor";
import type { Store } from "./store";

/** The holder refreshes `heartbeatAt` this often. */
export const LOCK_HEARTBEAT_MS = 10_000;
/** A lock whose heartbeat is older than this is considered abandoned. */
export const LOCK_STALE_MS = 30_000;
/** While waiting for a live lock, try again this often. */
export const LOCK_RETRY_MS = 5_000;

export class LockHeldError extends Error {}
export class LockAbortedError extends Error {}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export type AcquireOptions = {
  /** true: wait while the heartbeat is fresh; false: throw `LockHeldError`. */
  wait: boolean;
  now?: () => number;
  timers?: Timers;
  /** Aborting stops the wait with `LockAbortedError`. */
  signal?: AbortSignal;
  /** With `wait`, a store error is reported here and the attempt retried after `LOCK_RETRY_MS`. */
  onError?: (e: unknown) => void;
};

/** One non-waiting attempt: create, or take over a stale lock. */
async function tryOnce(store: Store, slot: string, now: number): Promise<boolean> {
  if (await store.tryCreateLock(slot, now)) return true;
  const cur = await store.readLock(slot);
  // Released between the create and the read: try again right away.
  if (cur === null) return store.tryCreateLock(slot, now);
  if (now - cur.heartbeatAt > LOCK_STALE_MS) {
    await store.releaseLock(slot);
    return store.tryCreateLock(slot, now);
  }
  return false;
}

export async function acquireLock(store: Store, slot: string, o: AcquireOptions): Promise<void> {
  const now = o.now ?? (() => store.now());
  const timers = o.timers ?? realTimers;
  for (;;) {
    if (o.signal?.aborted) throw new LockAbortedError("lock wait aborted");
    let got: boolean;
    try {
      got = await tryOnce(store, slot, now());
    } catch (e) {
      if (!o.wait) throw e;
      o.onError?.(e);
      got = false;
    }
    if (got) return;
    if (!o.wait) throw new LockHeldError(`instant-commands: worker lock "${slot}" is held`);
    await new Promise<void>((resolve) => {
      const h = timers.set(done, LOCK_RETRY_MS);
      o.signal?.addEventListener("abort", done, { once: true });
      function done() {
        timers.clear(h);
        o.signal?.removeEventListener("abort", done);
        resolve();
      }
    });
  }
}

/** Non-waiting re-acquire, used by the heartbeat after the lock was lost. */
export async function tryAcquireLock(store: Store, slot: string, now: number): Promise<boolean> {
  return tryOnce(store, slot, now);
}
