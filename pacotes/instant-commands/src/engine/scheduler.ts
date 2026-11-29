// Worker loop: single-worker lock, discovery, an in-memory queue with
// concurrency and per-scope serialization, re-arming of retry/sleep outcomes,
// and a draining shutdown. Single process: the queue lives in memory.
import { latestDue, nextRun } from "./cron";
import { alarm, Discovery, DISCOVERY_LIMIT, dueAt, errorClass, every, type Alarm } from "./discovery";
import { EXPIRED, execute, executeCron, type Outcome, type Timers } from "./executor";
import type { CronDef, HandlerDef } from "./handler-def";
import { cronRunId } from "./ids";
import { acquireLock, LOCK_HEARTBEAT_MS, LockAbortedError, tryAcquireLock } from "./lock";
import { backoffMs, RETRY_PRESETS } from "./retry";
import { StoreExistsError, StoreMissingError, StoreUniqueError, type CommandRow, type CronRunRow, type Store } from "./store";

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

type CommandItem = {
  kind: "command";
  key: string;
  entity: string;
  id: string;
  row: CommandRow;
  def: HandlerDef;
  scope: string | null;
};
type CronItem = { kind: "cron"; key: string; id: string; row: CronRunRow; cron: CronDef; scope: null };
type Item = CommandItem | CronItem;

const MINUTE_MS = 60_000;

/** Backoff for an unexpected throw; falls back to the default policy if the item's own is unusable. */
function safeBackoff(item: Item, n: number): number {
  const policy = item.kind === "cron" ? item.cron.retry : item.def.retry;
  try {
    return backoffMs(policy, n);
  } catch {
    return backoffMs(RETRY_PRESETS.default, n);
  }
}

const macrotask = () =>
  new Promise<void>((r) => (typeof setImmediate === "function" ? setImmediate(r) : setTimeout(r, 0)));

export class Scheduler {
  private readonly store: Store;
  private readonly db: unknown;
  private readonly byEntity = new Map<string, HandlerDef>();
  private readonly crons = new Map<string, CronDef>();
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
  /** Consecutive unexpected throws of `execute` per item (backoff of the R11 retry). */
  private readonly throws = new Map<string, number>();
  private readonly running = new Map<string, { item: Item; done: Promise<void> }>();
  private readonly waiting = new Map<string, { item: Item; alarm: Alarm }>();
  private discovery: Discovery | undefined;
  private heartbeat: { cancel(): void } | undefined;
  private readonly abort = new AbortController();
  private started = false;
  private stopping = false;
  private locked = false;
  private changeWaiters: (() => void)[] = [];
  private stopPromise: Promise<void> | undefined;
  // crons
  private bootMinute = 0;
  /** Crons whose schedule row is in sync with the declaration this boot. */
  private readonly schedulesReady = new Set<string>();
  /** runOnStart runs still to create this boot (retried on each poll until created). */
  private readonly bootRunsDue = new Set<string>();
  private readonly cronAlarms = new Map<string, Alarm>();
  private readonly cronChecking = new Set<string>();
  private cronLoop: { cancel(): void } | undefined;

  constructor(o: { store: Store; defs: Map<string, HandlerDef>; crons: CronDef[]; db: unknown; opts: WorkerOptions }) {
    const opts = o.opts;
    this.store = o.store;
    this.db = o.db;
    for (const def of o.defs.values()) this.byEntity.set(def.command.entity, def);
    for (const c of o.crons) {
      if (this.crons.has(c.name)) throw new Error(`instant-commands: duplicate cron name "${c.name}"`);
      this.crons.set(c.name, c);
    }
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
        onError: (e) => this.log("ic.worker.lock_error", { errorClass: errorClass(e) }),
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
    await this.startCrons();
    if (this.stopping) return;
    this.log("ic.worker.started", { entities: this.byEntity.size, crons: this.crons.size, concurrency: this.concurrency });
  }

  /** Idempotent: a second call returns the stop already in progress. */
  stop(): Promise<void> {
    return (this.stopPromise ??= this.doStop());
  }

  private async doStop(): Promise<void> {
    this.stopping = true;
    this.abort.abort();
    this.discovery?.stop();
    this.cronLoop?.cancel();
    for (const a of this.cronAlarms.values()) a.cancel();
    this.cronAlarms.clear();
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
    // While draining the lock is still ours: keep it fresh until it is released.
    if (this.stopping && !this.locked) return;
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

  // ---- crons ---------------------------------------------------------------

  private async startCrons(): Promise<void> {
    if (this.crons.size === 0) return;
    this.bootMinute = Math.floor(this.now() / MINUTE_MS) * MINUTE_MS;
    for (const c of this.crons.values()) if (c.runOnStart) this.bootRunsDue.add(c.name);
    await this.cronTick();
    if (this.stopping) return;
    this.cronLoop = every(this.timers, this.now, this.pollMs, () => void this.cronTick());
  }

  /** Every poll: sync schedules, create due runs, then offer every due cron run (recovery included). */
  private async cronTick(): Promise<void> {
    if (!this.active()) return;
    for (const name of this.crons.keys()) {
      if (!this.active()) return;
      await this.checkCron(name);
    }
    if (!this.active()) return;
    try {
      const rows = await this.store.listDueCronRuns(this.now() + this.pollMs * 2, DISCOVERY_LIMIT);
      for (const r of rows) this.offerCronRun(r);
    } catch (e) {
      this.log("ic.cron.poll_error", { errorClass: errorClass(e) });
    }
  }

  /** One cron: schedule row, runOnStart, the due run, and an alarm for the next slot. */
  private async checkCron(name: string): Promise<void> {
    const cron = this.crons.get(name)!;
    if (this.cronChecking.has(name) || !this.active()) return;
    this.cronChecking.add(name);
    try {
      const sched = await this.syncSchedule(cron);
      if (!sched) return;
      if (this.bootRunsDue.has(name)) {
        if (await this.createCronRun(cron, this.bootMinute)) this.bootRunsDue.delete(name);
      }
      let nextRunAt = sched.nextRunAt;
      const now = this.now();
      if (nextRunAt <= now) {
        const due = latestDue(cron.schedule, cron.timezone, nextRunAt, now);
        if (!(await this.createCronRun(cron, due))) return;
        nextRunAt = nextRun(cron.schedule, cron.timezone, now);
        try {
          await this.store.putSchedule({ ...sched, nextRunAt, lastRunAt: due });
        } catch (e) {
          // The run exists; the next check re-creates the same id and is refused.
          this.log("ic.cron.schedule_error", { cron: name, errorClass: errorClass(e) });
          return;
        }
      }
      this.armCron(name, nextRunAt);
    } catch (e) {
      this.log("ic.cron.check_error", { cron: name, errorClass: errorClass(e) });
    } finally {
      this.cronChecking.delete(name);
    }
  }

  /** Writes the schedule row when missing or when the declaration changed. Null on error. */
  private async syncSchedule(cron: CronDef) {
    const tz = cron.timezone ?? null;
    try {
      const cur = await this.store.getSchedule(cron.name);
      if (this.schedulesReady.has(cron.name) && cur) return cur;
      if (cur && cur.schedule === cron.schedule && cur.timezone === tz) {
        this.schedulesReady.add(cron.name);
        return cur;
      }
      const row = {
        name: cron.name,
        schedule: cron.schedule,
        timezone: tz,
        nextRunAt: nextRun(cron.schedule, cron.timezone, this.now()),
        lastRunAt: cur?.lastRunAt ?? null,
      };
      await this.store.putSchedule(row);
      this.schedulesReady.add(cron.name);
      return row;
    } catch (e) {
      this.log("ic.cron.schedule_error", { cron: cron.name, errorClass: errorClass(e) });
      return null;
    }
  }

  /**
   * Creates the run for `scheduledFor` with a deterministic id; an existing id means
   * it was already created (another boot, or a lost schedule write). True when the
   * run exists afterwards.
   */
  private async createCronRun(cron: CronDef, scheduledFor: number): Promise<boolean> {
    const now = this.now();
    const id = cronRunId(cron.name, scheduledFor);
    const row: CronRunRow = {
      id,
      key: id,
      name: cron.name,
      scheduledFor,
      status: "pending",
      availableAt: now,
      attempts: 0,
      errorCode: null,
      createdAt: now,
      finishedAt: null,
    };
    try {
      await this.store.transact([{ op: "createCronRun", row }]);
      this.log("ic.cron.created", { cron: cron.name, run: row.id, scheduledFor });
      this.offerCronRun(row);
      return true;
    } catch (e) {
      if (e instanceof StoreExistsError || e instanceof StoreUniqueError) return true;
      this.log("ic.cron.create_error", { cron: cron.name, run: row.id, errorClass: errorClass(e) });
      return false;
    }
  }

  private armCron(name: string, at: number): void {
    if (this.stopping) return;
    const prev = this.cronAlarms.get(name);
    if (prev?.at === at) return;
    prev?.cancel();
    this.cronAlarms.set(
      name,
      alarm(this.timers, this.now, at, () => {
        this.cronAlarms.delete(name);
        void this.checkCron(name);
      }),
    );
  }

  private offerCronRun(row: CronRunRow): void {
    if (this.stopping) return;
    const cron = this.crons.get(row.name);
    // A run of a cron no longer declared stays as it is.
    if (!cron) return;
    const key = `icRuns:${row.id}`;
    if (this.running.has(key) || this.queued.has(key) || this.waiting.has(key)) return;
    this.schedule({ kind: "cron", key, id: row.id, row, cron, scope: null }, row.availableAt);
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
    const item: Item = { kind: "command", key, entity, id: row.id, row, def, scope: this.scopeOf(def, row) };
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
    let outcome: Outcome;
    try {
      outcome = await this.executeItem(item);
      this.throws.delete(item.key);
    } catch (e) {
      // Unexpected (the dev determinism check after a terminal, or an engine bug): never drop
      // the item, or a `running` row would wait for the next restart (R11). Retry with backoff;
      // a row that already ended is `gone` on the next pick-up.
      this.log(item.kind === "cron" ? "ic.cron.error" : "ic.command.error", {
        ...this.fields(item),
        errorClass: errorClass(e),
      });
      const n = (this.throws.get(item.key) ?? 0) + 1;
      this.throws.set(item.key, n);
      outcome = { kind: "retry", at: this.now() + safeBackoff(item, n), code: "UNEXPECTED" };
    } finally {
      this.running.delete(item.key);
    }
    this.handleOutcome(item, outcome);
    this.pump();
    this.notifyChange();
  }

  private fields(item: Item): Record<string, unknown> {
    return item.kind === "cron" ? { cron: item.cron.name, run: item.id } : { entity: item.entity, command: item.id };
  }

  private async executeItem(item: Item): Promise<Outcome> {
    if (item.kind === "cron") {
      return executeCron({
        store: this.store,
        cron: item.cron,
        row: item.row,
        db: this.db,
        now: this.now,
        log: this.log,
        devReplayTwice: this.devReplayTwice,
        timers: this.timers,
      });
    }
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
  private async normalizeCreatedAt(item: CommandItem): Promise<Outcome | null> {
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
    const f = this.fields(item);
    const ns = item.kind === "cron" ? "ic.cron" : "ic.command";
    switch (o.kind) {
      case "done":
      case "cancelled":
      case "gone":
        this.throws.delete(item.key);
        this.log(`${ns}.${o.kind}`, f);
        return;
      case "failed":
        this.throws.delete(item.key);
        this.log(o.code === EXPIRED ? `${ns}.expired` : `${ns}.failed`, { ...f, code: o.code });
        return;
      case "retry":
        this.log(`${ns}.retry`, { ...f, code: o.code, at: o.at });
        this.schedule(item, o.at);
        return;
      case "sleep":
        this.log(`${ns}.sleep`, { ...f, until: o.until });
        this.schedule(item, o.until);
        return;
    }
  }
}
