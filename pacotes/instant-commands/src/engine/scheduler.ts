// Worker loop: single-worker lock, discovery, an in-memory queue with
// concurrency and per-scope serialization, re-arming of retry/sleep outcomes,
// and a draining shutdown. Single process: the queue lives in memory.
import { alarm, Discovery, dueAt, errorClass, every, type Alarm } from "./discovery";
import { EXPIRED, execute, type Outcome, type Timers } from "./executor";
import type { CronDef, HandlerDef } from "./handler-def";
import { acquireLock, LOCK_HEARTBEAT_MS, LockAbortedError, tryAcquireLock } from "./lock";
import { backoffMs } from "./retry";
import { StoreMissingError, type CommandRow, type Store } from "./store";

export type WorkerOptions = {
  concurrency?: number;
  pollMs?: number;
  resubscribeMs?: number;
  drainMs?: number;
  lockSlot?: string;
  devReplayTwice?: boolean;
  log?: (ev: string, f: Record<string, unknown>) => void;
  /** Injectable clock (tests); defaults to `store.now()`. */
  now?: () => number;
  /** Injectable timers (tests); defaults to setTimeout/clearTimeout. */
  timers?: Timers;
};

export const DEFAULT_CONCURRENCY = 2;
export const DEFAULT_POLL_MS = 30_000;
export const DEFAULT_RESUBSCRIBE_MS = 300_000;
export const DEFAULT_DRAIN_MS = 20_000;
export const DEFAULT_LOCK_SLOT = "main";
/** A createdAt further than this in the future is clamped to now before the first run (ruling R3). */
export const CREATED_AT_SKEW_MS = 60_000;

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

type Item = { key: string; entity: string; id: string; row: CommandRow; def: HandlerDef; scope: string | null };

const macrotask = () =>
  new Promise<void>((r) => (typeof setImmediate === "function" ? setImmediate(r) : setTimeout(r, 0)));

export class Scheduler {
  private readonly store: Store;
  private readonly db: unknown;
  private readonly byEntity = new Map<string, HandlerDef>();
  private readonly concurrency: number;
  private readonly pollMs: number;
  private readonly resubscribeMs: number;
  private readonly drainMs: number;
  private readonly slot: string;
  private readonly devReplayTwice: boolean;
  private readonly log: (ev: string, f: Record<string, unknown>) => void;
  private readonly now: () => number;
  private readonly timers: Timers;

  private readonly queued = new Map<string, Item>();
  private readonly running = new Map<string, { item: Item; done: Promise<void> }>();
  private readonly waiting = new Map<string, { item: Item; alarm: Alarm }>();
  private discovery: Discovery | undefined;
  private heartbeat: { cancel(): void } | undefined;
  private readonly abort = new AbortController();
  private started = false;
  private stopping = false;
  private locked = false;
  private changeWaiters: (() => void)[] = [];

  constructor(o: { store: Store; defs: Map<string, HandlerDef>; crons: CronDef[]; db: unknown; opts: WorkerOptions }) {
    const opts = o.opts;
    this.store = o.store;
    this.db = o.db;
    for (const def of o.defs.values()) this.byEntity.set(def.command.entity, def);
    // Crons are wired in Task 7; o.crons is accepted and ignored for now.
    this.concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);
    this.pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
    this.resubscribeMs = opts.resubscribeMs ?? DEFAULT_RESUBSCRIBE_MS;
    this.drainMs = opts.drainMs ?? DEFAULT_DRAIN_MS;
    this.slot = opts.lockSlot ?? DEFAULT_LOCK_SLOT;
    this.devReplayTwice = opts.devReplayTwice ?? false;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? (() => o.store.now());
    this.timers = opts.timers ?? realTimers;
  }

  // ---- lifecycle -----------------------------------------------------------

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      await acquireLock(this.store, this.slot, {
        wait: true,
        now: this.now,
        timers: this.timers,
        signal: this.abort.signal,
      });
    } catch (e) {
      if (e instanceof LockAbortedError) return;
      throw e;
    }
    if (this.stopping) {
      await this.release();
      return;
    }
    this.locked = true;
    this.heartbeat = every(this.timers, this.now, LOCK_HEARTBEAT_MS, () => void this.beat());
    this.discovery = new Discovery({
      store: this.store,
      entities: [...this.byEntity.keys()],
      pollMs: this.pollMs,
      resubscribeMs: this.resubscribeMs,
      now: this.now,
      timers: this.timers,
      log: this.log,
      offer: (entity, row) => this.offer(entity, row),
    });
    await this.discovery.start();
    if (this.stopping) return;
    this.log("ic.worker.started", { entities: this.byEntity.size, concurrency: this.concurrency });
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.abort.abort();
    this.discovery?.stop();
    for (const w of this.waiting.values()) w.alarm.cancel();
    this.waiting.clear();
    this.queued.clear();
    const inflight = [...this.running.values()].map((r) => r.done);
    let drained = true;
    if (inflight.length) {
      let handle: unknown;
      const timeout = new Promise<false>((r) => (handle = this.timers.set(() => r(false), this.drainMs)));
      drained = await Promise.race([Promise.all(inflight).then(() => true as const), timeout]);
      this.timers.clear(handle);
    }
    this.heartbeat?.cancel();
    const abandoned = this.running.size;
    if (this.locked) await this.release();
    this.notifyChange();
    if (this.started) this.log("ic.worker.stopped", { drained, abandoned });
  }

  /** Tests only: resolves when nothing is running and nothing runnable is queued. */
  async idle(): Promise<void> {
    for (;;) {
      await macrotask();
      const runnable = this.queued.size > 0 && this.active();
      if (this.running.size === 0 && !runnable) return;
      await new Promise<void>((r) => this.changeWaiters.push(r));
    }
  }

  private active(): boolean {
    return this.locked && !this.stopping;
  }

  private notifyChange(): void {
    const ws = this.changeWaiters;
    this.changeWaiters = [];
    for (const w of ws) w();
  }

  private async release(): Promise<void> {
    this.locked = false;
    try {
      await this.store.releaseLock(this.slot);
    } catch (e) {
      // The lock goes stale on its own after LOCK_STALE_MS.
      this.log("ic.worker.release_error", { errorClass: errorClass(e) });
    }
  }

  private async beat(): Promise<void> {
    if (this.stopping) return;
    const now = this.now();
    if (this.locked) {
      try {
        await this.store.heartbeatLock(this.slot, now);
      } catch (e) {
        if (e instanceof StoreMissingError) {
          // Another worker took it over as stale: stop taking work until it is ours again.
          this.locked = false;
          this.log("ic.worker.lock_lost", {});
        } else {
          this.log("ic.worker.heartbeat_error", { errorClass: errorClass(e) });
        }
      }
      return;
    }
    try {
      if (await tryAcquireLock(this.store, this.slot, now)) {
        if (this.stopping) return void (await this.release());
        this.locked = true;
        this.log("ic.worker.lock_regained", {});
        this.pump();
      }
    } catch (e) {
      this.log("ic.worker.heartbeat_error", { errorClass: errorClass(e) });
    }
  }

  // ---- queue ---------------------------------------------------------------

  private scopeOf(def: HandlerDef, row: CommandRow): string | null {
    if (!def.queueBy) return null;
    const v = row.args?.[def.queueBy];
    return v == null ? null : `${def.queueBy}:${String(v)}`;
  }

  /** A row found by discovery (or re-armed): queue it now or arm a timer for it. */
  private offer(entity: string, row: CommandRow): void {
    if (this.stopping) return;
    const def = this.byEntity.get(entity);
    if (!def) return;
    const key = `${entity}:${row.id}`;
    // Never run the same command twice at once; an already queued one keeps its place.
    if (this.running.has(key) || this.queued.has(key)) return;
    // An armed timer (often from our own retry/sleep outcome) stays as it is.
    if (this.waiting.has(key)) return;
    const item: Item = { key, entity, id: row.id, row, def, scope: this.scopeOf(def, row) };
    this.schedule(item, dueAt(row));
  }

  private schedule(item: Item, at: number | null): void {
    if (this.stopping) return;
    if (at === null || at <= this.now()) {
      this.queued.set(item.key, item);
      this.pump();
      return;
    }
    const a = alarm(this.timers, this.now, at, () => {
      if (this.waiting.get(item.key)?.alarm !== a) return;
      this.waiting.delete(item.key);
      if (this.stopping || this.running.has(item.key)) return;
      this.queued.set(item.key, item);
      this.pump();
    });
    this.waiting.set(item.key, { item, alarm: a });
  }

  private pump(): void {
    if (!this.active()) return;
    if (this.running.size >= this.concurrency || this.queued.size === 0) return;
    const busy = new Set<string>();
    for (const r of this.running.values()) if (r.item.scope) busy.add(r.item.scope);
    // FIFO by createdAt: within a scope the oldest runs first; a busy scope never blocks others.
    const order = [...this.queued.values()].sort(
      (a, b) => a.row.createdAt - b.row.createdAt || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    );
    for (const item of order) {
      if (this.running.size >= this.concurrency) break;
      if (item.scope && busy.has(item.scope)) continue;
      this.queued.delete(item.key);
      if (item.scope) busy.add(item.scope);
      const slot = { item, done: Promise.resolve() };
      this.running.set(item.key, slot);
      slot.done = this.runItem(item);
    }
  }

  private async runItem(item: Item): Promise<void> {
    // Let `pump` register the run before anything in it can finish.
    await Promise.resolve();
    let outcome: Outcome | null = null;
    try {
      outcome = await this.executeItem(item);
    } catch (e) {
      // execute throws only from the dev determinism check, after the terminal was written.
      this.log("ic.command.error", { entity: item.entity, command: item.id, errorClass: errorClass(e) });
    } finally {
      this.running.delete(item.key);
    }
    if (outcome) this.handleOutcome(item, outcome);
    this.pump();
    this.notifyChange();
  }

  private async executeItem(item: Item): Promise<Outcome> {
    const normalized = await this.normalizeCreatedAt(item);
    if (normalized) return normalized;
    return execute({
      store: this.store,
      def: item.def,
      row: item.row,
      db: this.db,
      now: this.now,
      log: this.log,
      devReplayTwice: this.devReplayTwice,
      timers: this.timers,
    });
  }

  /**
   * Ruling R3: a createdAt far in the future (client clock or tampering) is clamped
   * to now before the first execution, since the runKey derives from it. Only rows
   * that never started: a running row's runKey is already in use.
   * Returns an outcome only when the command is gone or the write must be retried.
   */
  private async normalizeCreatedAt(item: Item): Promise<Outcome | null> {
    const now = this.now();
    if (item.row.createdAt <= now + CREATED_AT_SKEW_MS) return null;
    const f = { entity: item.entity, command: item.id };
    try {
      const fresh = await this.store.loadCommand(item.entity, item.id);
      if (!fresh) return { kind: "gone" };
      if ((fresh.status !== "pending" && fresh.status !== "scheduled") || fresh.createdAt <= now + CREATED_AT_SKEW_MS) {
        return null;
      }
      await this.store.transact([{ op: "updateCommand", entity: item.entity, id: item.id, data: { createdAt: now } }]);
      this.log("ic.command.created_at_clamped", f);
      item.row = { ...fresh, createdAt: now };
      return null;
    } catch (e) {
      if (e instanceof StoreMissingError) return { kind: "gone" };
      this.log("ic.command.normalize_error", { ...f, errorClass: errorClass(e) });
      return { kind: "retry", at: now + backoffMs(item.def.retry, 1), code: "UNEXPECTED" };
    }
  }

  private handleOutcome(item: Item, o: Outcome): void {
    const f: Record<string, unknown> = { entity: item.entity, command: item.id };
    switch (o.kind) {
      case "done":
      case "cancelled":
      case "gone":
        this.log(`ic.command.${o.kind}`, f);
        return;
      case "failed":
        this.log(o.code === EXPIRED ? "ic.command.expired" : "ic.command.failed", { ...f, code: o.code });
        return;
      case "retry":
        this.log("ic.command.retry", { ...f, code: o.code, at: o.at });
        this.schedule(item, o.at);
        return;
      case "sleep":
        this.log("ic.command.sleep", { ...f, until: o.until });
        this.schedule(item, o.until);
        return;
    }
  }
}
