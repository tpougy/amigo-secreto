// Work discovery: a live subscription to `pending` rows per entity, a periodic
// `listDue` scan for scheduled/backoff/sleep rows plus a `pending`/`running` scan (safety
// net for a subscription that is down, and for a `running` row nothing tracks), a periodic resubscription, and capped timers
// (like OpenWorkflow's MAX_TIMER_DELAY_MS).
import type { Timers } from "./executor";
import type { CommandRow, Store } from "./store";

/** Largest delay setTimeout accepts (2^31 - 1 ms, about 24.8 days). */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** Max rows per `listByStatus`/`listDue` query. */
export const DISCOVERY_LIMIT = 1000;

export type Alarm = { readonly at: number; cancel(): void };

/** Fires `fn` once `now() >= at`; re-arms when the capped timer fires early. */
export function alarm(timers: Timers, now: () => number, at: number, fn: () => void): Alarm {
  let handle: unknown;
  let cancelled = false;
  const arm = () => {
    const delay = Math.min(Math.max(0, at - now()), MAX_TIMER_DELAY_MS);
    handle = timers.set(() => {
      if (cancelled) return;
      if (now() < at) arm();
      else fn();
    }, delay);
  };
  arm();
  return {
    at,
    cancel() {
      cancelled = true;
      timers.clear(handle);
    },
  };
}

/** Repeats `fn` every `ms` (capped timers) until cancelled. */
export function every(timers: Timers, now: () => number, ms: number, fn: () => void): { cancel(): void } {
  let current: Alarm | undefined;
  let cancelled = false;
  const next = () => {
    current = alarm(timers, now, now() + ms, () => {
      if (cancelled) return;
      next();
      fn();
    });
  };
  next();
  return {
    cancel() {
      cancelled = true;
      current?.cancel();
    },
  };
}

/**
 * When a row may run: the later of `runAt` and `availableAt` (a started scheduled
 * command keeps its past `runAt`; a stale `availableAt` from an old retry is past).
 * null = now.
 */
export function dueAt(row: CommandRow): number | null {
  const ts = [row.runAt, row.availableAt].filter((t): t is number => typeof t === "number");
  return ts.length ? Math.max(...ts) : null;
}

export type DiscoveryOptions = {
  store: Store;
  entities: string[];
  pollMs: number;
  resubscribeMs: number;
  now: () => number;
  timers: Timers;
  log: (ev: string, f: Record<string, unknown>) => void;
  /** Called with every row found, from any source. */
  offer: (entity: string, row: CommandRow) => void;
};

export class Discovery {
  private unsubs: (() => void)[] = [];
  private loops: { cancel(): void }[] = [];
  private recovered = new Set<string>();
  private stopped = false;
  private ticking = false;

  constructor(private readonly o: DiscoveryOptions) {}

  /** Boot recovery, subscriptions, a first poll and the periodic loops. */
  async start(): Promise<void> {
    await this.recover();
    if (this.stopped) return;
    this.subscribe();
    await this.poll();
    if (this.stopped) return;
    const { timers, now, pollMs, resubscribeMs } = this.o;
    this.loops.push(
      every(timers, now, pollMs, () => void this.tick()),
      every(timers, now, resubscribeMs, () => {
        if (this.stopped) return;
        this.unsubscribe();
        this.subscribe();
      }),
    );
  }

  stop(): void {
    this.stopped = true;
    for (const l of this.loops) l.cancel();
    this.loops = [];
    this.unsubscribe();
  }

  private async tick(): Promise<void> {
    // A slow store must not stack overlapping scans.
    if (this.ticking) return;
    this.ticking = true;
    try {
      // A recovery that failed at boot is retried on every poll until it succeeds.
      await this.recover();
      await this.poll();
    } finally {
      this.ticking = false;
    }
  }

  /** Every `running` command goes back to the queue (replay). */
  private async recover(): Promise<void> {
    for (const entity of this.o.entities) {
      if (this.recovered.has(entity) || this.stopped) continue;
      try {
        const rows = await this.o.store.listByStatus(entity, ["running"], DISCOVERY_LIMIT);
        if (this.stopped) return;
        for (const r of rows) this.o.offer(entity, r);
        this.recovered.add(entity);
      } catch (e) {
        this.o.log("ic.discovery.recover_error", { entity, errorClass: errorClass(e) });
      }
    }
  }

  private async poll(): Promise<void> {
    const until = this.o.now() + this.o.pollMs * 2;
    for (const entity of this.o.entities) {
      if (this.stopped) return;
      try {
        const rows = await this.o.store.listDue(entity, until, DISCOVERY_LIMIT);
        if (this.stopped) return;
        for (const r of rows) this.o.offer(entity, r);
        // Safety net: pending rows the subscription missed (error, reconnect window), and
        // `running` rows nothing tracks (listDue skips a null availableAt; R11). `offer` skips
        // rows already queued, running or armed.
        const open = await this.o.store.listByStatus(entity, ["pending", "running"], DISCOVERY_LIMIT);
        if (this.stopped) return;
        for (const r of open) this.o.offer(entity, r);
      } catch (e) {
        this.o.log("ic.discovery.poll_error", { entity, errorClass: errorClass(e) });
      }
    }
  }

  private subscribe(): void {
    for (const entity of this.o.entities) {
      try {
        this.unsubs.push(
          this.o.store.subscribePending(entity, (rows) => {
            if (this.stopped) return;
            for (const r of rows) this.o.offer(entity, r);
          }),
        );
      } catch (e) {
        this.o.log("ic.discovery.subscribe_error", { entity, errorClass: errorClass(e) });
      }
    }
  }

  private unsubscribe(): void {
    for (const u of this.unsubs) {
      try {
        u();
      } catch {
        // best effort
      }
    }
    this.unsubs = [];
  }
}

export function errorClass(e: unknown): string {
  if (typeof e === "object" && e !== null) return e.constructor?.name ?? "Object";
  return typeof e;
}
