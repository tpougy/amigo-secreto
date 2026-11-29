// Production Store over the Instant admin SDK. Every engine write on a command row is an
// `update(..., { upsert: false })`; every step, terminal, cron run and lock is a `create`.
// The "exactly once" fence of a step is its unique `key` (spec 5.2, R9): the server's
// "Creating entities that exist" check is not atomic, so two concurrent creates of the
// same entity id both commit. A unique attribute is atomic only across *different*
// entities, so each step row is created under a fresh entity id; the logical
// deterministic id is `uuidv5(key)` (= `stepId`), and lookups go by `key`.
import { id as randomId, InstantAPIError, type InstantAdminDatabase } from "@instantdb/admin";
import type { Timers } from "./executor";
import { uuidv5 } from "./ids";
import {
  StoreExistsError,
  StoreMissingError,
  StoreRejectedError,
  StoreTransientError,
  StoreUniqueError,
  type CommandRow,
  type CommandStatus,
  type CronRunRow,
  type EngineOp,
  type ScheduleRow,
  type StepRow,
  type Store,
} from "./store";

/** Command-row attributes owned by the engine; every other attribute or link is an arg. */
const ENGINE_ATTRS = [
  "status",
  "createdAt",
  "runAt",
  "availableAt",
  "attempts",
  "version",
  "deadlineAt",
  "cancelRequested",
  "phase",
  "result",
  "errorCode",
  "error",
  "finishedAt",
] as const;
const ENGINE_ATTR_SET = new Set<string>(ENGINE_ATTRS);
const CRON_RUN_FIELDS = ["key", "name", "scheduledFor", "status", "availableAt", "attempts", "errorCode", "createdAt", "finishedAt"] as const;

/** icSchedules id of a cron (`name` is also unique). */
export function scheduleId(name: string): string {
  return uuidv5(`icSchedules:${name}`);
}

type ApiErrorLike = { status?: unknown; body?: { type?: unknown; message?: unknown; hint?: unknown } };

/**
 * instantdb-rust answers `record-not-unique` with `hint: {"record-type": "triples"}` (no
 * attribute) when two concurrent transactions insert the same new (entity, attr, value)
 * triple. That is not a unique violation (a genuine one has `record-type: "triple"` plus
 * `label`/`attr-id`), and the refusal applied nothing, so the transaction can be resent (R10).
 */
export function isTripleConflict(e: unknown): boolean {
  if (typeof e !== "object" || e === null || !("body" in e)) return false;
  const body = (e as ApiErrorLike).body;
  if (body?.type !== "record-not-unique") return false;
  const hint = (typeof body.hint === "object" && body.hint !== null ? body.hint : {}) as Record<string, unknown>;
  return hint["record-type"] === "triples" && hint.label == null && hint["attr-id"] == null;
}

/** Resends of a transaction refused by a triple conflict before it counts as transient. */
export const TRIPLE_CONFLICT_RESENDS = 3;

/** Maps an admin SDK failure to the Store* classes. Never copies the server message (it may carry data). */
export function classifyInstantError(e: unknown): Error {
  if (
    e instanceof StoreExistsError ||
    e instanceof StoreMissingError ||
    e instanceof StoreUniqueError ||
    e instanceof StoreRejectedError ||
    e instanceof StoreTransientError
  ) {
    return e;
  }
  const api = e instanceof InstantAPIError || (typeof e === "object" && e !== null && "body" in e && "status" in e);
  if (api) {
    const { status, body } = e as ApiErrorLike;
    const type = body?.type;
    const message = typeof body?.message === "string" ? body.message : "";
    if (type === "validation-failed" && message.includes("Creating entities that exist")) {
      return new StoreExistsError("Creating entities that exist", { cause: e });
    }
    if (type === "validation-failed" && message.includes("Updating entities that don't exist")) {
      return new StoreMissingError("Updating entities that don't exist", { cause: e });
    }
    if (isTripleConflict(e)) return new StoreTransientError("transient: triple conflict", { cause: e });
    if (type === "record-not-unique") return new StoreUniqueError("record-not-unique", { cause: e });
    if (typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429) {
      return new StoreRejectedError(`rejected: ${status} ${typeof type === "string" ? type : "unknown"}`, { cause: e });
    }
  }
  return new StoreTransientError(`transient: ${className(e)}`, { cause: e });
}

function className(e: unknown): string {
  if (typeof e === "object" && e !== null) return e.constructor?.name ?? "Object";
  return typeof e;
}

/** A link value as returned by the server: an id, an object, or an array of either. */
function linkIds(v: unknown): string[] {
  const arr = Array.isArray(v) ? v : v == null ? [] : [v];
  return arr
    .map((x) => (typeof x === "string" ? x : typeof x === "object" && x !== null ? (x as { id?: unknown }).id : null))
    .filter((x): x is string => typeof x === "string");
}

/**
 * A date attribute as epoch ms. Command `createdAt`/`finishedAt` are `i.date()` (R13): the
 * engine writes numbers, but the SDK may hand back an ISO string (or a numeric string).
 * null/undefined pass through; an unparsable value is returned as is.
 */
export function toEpochMs<T>(v: T): number | Extract<T, null | undefined> {
  if (typeof v === "number") return v;
  if (v instanceof Date) return v.getTime();
  if (typeof v === "string") {
    const n = /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : Date.parse(v);
    if (Number.isFinite(n)) return n;
  }
  return v as Extract<T, null | undefined>;
}

/** Command attributes stored as `i.date()`. */
const DATE_ATTRS = new Set(["createdAt", "finishedAt"]);

function stripUndefined(o: Record<string, unknown>, dropNull: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined && !(dropNull && v === null)) out[k] = v;
  return out;
}

type LinkInfo = { label: string; many: boolean };

/** Resubscribe delays after a subscription error, as in v1 (`src/worker/subscription.ts`). */
export const SUBSCRIBE_BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export class InstantStore implements Store {
  private readonly db: InstantAdminDatabase<any>;
  private readonly entities: string[];
  private readonly uniqueAttrs: Record<string, string | undefined>;
  private readonly log: (ev: string, f: Record<string, unknown>) => void;
  private readonly timers: Timers;
  private readonly backoffMs: number[];
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly links = new Map<string, LinkInfo[]>();

  constructor(
    db: InstantAdminDatabase<any>,
    o: {
      entities: string[];
      uniqueAttrs: Record<string, string | undefined>;
      log?: (ev: string, f: Record<string, unknown>) => void;
      /** Timers for the subscription backoff (tests). */
      timers?: Timers;
      backoffMs?: number[];
      /** Jitter wait between triple-conflict resends (tests). */
      sleep?: (ms: number) => Promise<void>;
      random?: () => number;
    },
  ) {
    this.db = db;
    this.entities = o.entities;
    this.uniqueAttrs = o.uniqueAttrs;
    this.log = o.log ?? (() => {});
    this.timers = o.timers ?? realTimers;
    this.backoffMs = o.backoffMs?.length ? o.backoffMs : SUBSCRIBE_BACKOFF_MS;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = o.random ?? Math.random;
  }

  now(): number {
    return Date.now();
  }

  /** Forward links declared on a command entity (its link args), from the db's schema. */
  private linksOf(entity: string): LinkInfo[] {
    let l = this.links.get(entity);
    if (!l) {
      const schema = (this.db as unknown as { config?: { schema?: { links?: Record<string, any> } } }).config?.schema;
      l = Object.values(schema?.links ?? {})
        .filter((d) => d?.forward?.on === entity)
        .map((d) => ({ label: String(d.forward.label), many: d.forward.has === "many" }));
      this.links.set(entity, l);
    }
    return l;
  }

  private get tx(): any {
    return this.db.tx;
  }

  // ---- writes -----------------------------------------------------------

  async transact(ops: EngineOp[]): Promise<void> {
    if (ops.length === 0) return;
    const chunks = ops.flatMap((op) => this.toChunks(op));
    await this.run(() => this.db.transact(chunks as any));
  }

  /**
   * Runs one server call, resending it (same chunks, 20-100 ms jitter) while the server
   * reports a triple conflict. Safe for exactly-once: the refusal applied nothing, and a
   * guard key that is really taken is refused again as a genuine unique violation.
   * Still conflicting after the resends: StoreTransientError (never StoreUniqueError).
   */
  private async run<T>(fn: () => Promise<T>): Promise<T> {
    for (let resends = 0; ; resends++) {
      try {
        return await fn();
      } catch (e) {
        if (isTripleConflict(e) && resends < TRIPLE_CONFLICT_RESENDS) {
          this.log("ic.store.triple_conflict_resend", { attempt: resends + 1 });
          await this.sleep(20 + Math.floor(this.random() * 81));
          continue;
        }
        throw classifyInstantError(e);
      }
    }
  }

  private toChunks(op: EngineOp): unknown[] {
    switch (op.op) {
      case "createStep": {
        const { id: _logical, ...row } = op.row;
        return [this.tx.icSteps[randomId()].create(stripUndefined(row, true))];
      }
      case "updateCommand": {
        const { attrs, links } = this.commandData(op.entity, op.data, false);
        let chunk = this.tx[op.entity][op.id].update(attrs, { upsert: false });
        if (Object.keys(links).length) chunk = chunk.link(links);
        return [chunk];
      }
      case "createCommand": {
        const { attrs, links } = this.commandData(op.entity, op.data, true);
        let chunk = this.tx[op.entity][op.id].create(attrs);
        if (Object.keys(links).length) chunk = chunk.link(links);
        return [chunk];
      }
      case "createCronRun": {
        const data: Record<string, unknown> = {};
        for (const k of CRON_RUN_FIELDS) data[k] = op.row[k];
        return [this.tx.icRuns[op.row.id].create(stripUndefined(data, true))];
      }
      case "updateCronRun": {
        const data: Record<string, unknown> = {};
        for (const k of CRON_RUN_FIELDS) if (k in op.data) data[k] = (op.data as Record<string, unknown>)[k];
        return [this.tx.icRuns[op.id].update(stripUndefined(data, false), { upsert: false })];
      }
      case "business":
        return Array.isArray(op.chunk) ? op.chunk : [op.chunk];
    }
  }

  /**
   * Splits command data into attributes and links. `uniqueValue` goes to the configured
   * unique attr; `args` (row shape) is flattened; `id`/`entity` are dropped.
   */
  private commandData(
    entity: string,
    data: Record<string, unknown>,
    create: boolean,
  ): { attrs: Record<string, unknown>; links: Record<string, string | string[]> } {
    const labels = new Set(this.linksOf(entity).map((l) => l.label));
    const flat: Record<string, unknown> = { ...((data.args as Record<string, unknown>) ?? {}), ...data };
    const attrs: Record<string, unknown> = {};
    const links: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(flat)) {
      if (k === "id" || k === "entity" || k === "args" || v === undefined) continue;
      if (k === "uniqueValue") {
        const attr = this.uniqueAttrs[entity];
        if (attr && !(attr in data)) attrs[attr] = v;
        continue;
      }
      if (labels.has(k)) {
        if (v != null) links[k] = v as string | string[];
        continue;
      }
      attrs[k] = v;
    }
    return { attrs: stripUndefined(attrs, create), links };
  }

  async putSchedule(row: ScheduleRow): Promise<void> {
    const { name, ...rest } = row;
    // Upsert keyed by name: the scheduler owns this row.
    await this.run(() => this.db.transact(this.tx.icSchedules[scheduleId(name)].update({ name, ...rest })));
  }

  /**
   * The lock row is created under a fresh entity id with `slot` unique: like the step
   * guard (R9), only a unique value across different entities is an atomic fence.
   */
  async tryCreateLock(slot: string, now: number): Promise<boolean> {
    try {
      await this.run(() => this.db.transact(this.tx.icWorker[randomId()].create({ slot, heartbeatAt: now })));
      return true;
    } catch (e) {
      if (e instanceof StoreExistsError || e instanceof StoreUniqueError) return false;
      throw e;
    }
  }

  private async lockRowId(slot: string): Promise<string | null> {
    const r = await this.query({ icWorker: { $: { where: { slot } } } });
    return r.icWorker?.[0]?.id ?? null;
  }

  async heartbeatLock(slot: string, now: number): Promise<void> {
    const id = await this.lockRowId(slot);
    if (!id) throw new StoreMissingError("Updating entities that don't exist");
    // upsert:false: a heartbeat racing a release must not recreate the lock.
    await this.run(() => this.db.transact(this.tx.icWorker[id].update({ heartbeatAt: now }, { upsert: false })));
  }

  async releaseLock(slot: string): Promise<void> {
    const id = await this.lockRowId(slot);
    if (id) await this.run(() => this.db.transact(this.tx.icWorker[id].delete()));
  }

  // ---- reads ------------------------------------------------------------

  private async query(q: Record<string, unknown>): Promise<Record<string, any[]>> {
    return this.run(() => this.db.query(q as any) as Promise<Record<string, any[]>>);
  }

  private commandQuery(entity: string, $: Record<string, unknown>): Record<string, unknown> {
    const sub: Record<string, unknown> = { $ };
    // Only the ids of linked entities: `toRow` reads nothing else from them.
    for (const l of this.linksOf(entity)) sub[l.label] = { $: { fields: ["id"] } };
    return { [entity]: sub };
  }

  private toRow(entity: string, r: Record<string, any>): CommandRow {
    const unique = this.uniqueAttrs[entity];
    const linkInfo = this.linksOf(entity);
    const labels = new Set(linkInfo.map((l) => l.label));
    const row: Record<string, unknown> = { id: r.id, entity };
    for (const k of ENGINE_ATTRS) if (r[k] !== undefined) row[k] = DATE_ATTRS.has(k) ? toEpochMs(r[k]) : r[k];
    row.attempts = typeof r.attempts === "number" ? r.attempts : 0;
    const args: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      if (k === "id" || k === unique || ENGINE_ATTR_SET.has(k) || labels.has(k) || v == null) continue;
      args[k] = v;
    }
    for (const l of linkInfo) {
      const ids = linkIds(r[l.label]);
      if (l.many) args[l.label] = ids;
      else if (ids[0] !== undefined) args[l.label] = ids[0];
    }
    row.args = args;
    if (unique) row.uniqueValue = r[unique] ?? null;
    return row as CommandRow;
  }

  async loadCommand(entity: string, id: string): Promise<CommandRow | null> {
    const r = await this.query(this.commandQuery(entity, { where: { id } }));
    const x = r[entity]?.[0];
    return x ? this.toRow(entity, x) : null;
  }

  async listByStatus(entity: string, status: CommandStatus[], limit: number): Promise<CommandRow[]> {
    const where = { status: status.length === 1 ? status[0] : { $in: status } };
    const r = await this.query(this.commandQuery(entity, { where, limit }));
    return (r[entity] ?? []).map((x) => this.toRow(entity, x));
  }

  async listDue(entity: string, until: number, limit: number): Promise<CommandRow[]> {
    // due = runAt ?? availableAt: rows with runAt by runAt, rows without by availableAt.
    const status = { $in: ["scheduled", "running"] };
    const [byRunAt, byAvailable] = await Promise.all([
      this.query(this.commandQuery(entity, { where: { status, runAt: { $lte: until } }, order: { runAt: "asc" }, limit })),
      this.query(
        this.commandQuery(entity, {
          where: { status, runAt: { $isNull: true }, availableAt: { $lte: until } },
          order: { availableAt: "asc" },
          limit,
        }),
      ),
    ]);
    const due = (r: CommandRow) => (r.runAt ?? r.availableAt)!;
    const seen = new Set<string>();
    return [...(byRunAt[entity] ?? []), ...(byAvailable[entity] ?? [])]
      .map((x) => this.toRow(entity, x))
      .filter((r) => !seen.has(r.id) && seen.add(r.id) && due(r) != null && due(r) <= until)
      .sort((a, b) => due(a) - due(b))
      .slice(0, limit);
  }

  private toStep(r: Record<string, any>): StepRow {
    const s: StepRow = {
      id: uuidv5(r.key),
      key: r.key,
      runKey: r.runKey,
      owner: r.owner,
      name: r.name,
      output: r.output ?? null,
      createdAt: r.createdAt,
    };
    if (r.outcome != null) s.outcome = r.outcome;
    return s;
  }

  async listSteps(runKey: string): Promise<StepRow[]> {
    const r = await this.query({ icSteps: { $: { where: { runKey } } } });
    return (r.icSteps ?? []).map((x) => this.toStep(x));
  }

  async getStep(key: string): Promise<StepRow | null> {
    const r = await this.query({ icSteps: { $: { where: { key } } } });
    const x = r.icSteps?.[0];
    return x ? this.toStep(x) : null;
  }

  /**
   * Live query on the entity's `pending` rows; every delivery passes the full current set
   * (repeats are normal). Same re-delivery logic as v1: on an error the subscription is
   * closed and reopened after a backoff (1/2/5/10/30 s) that resets on the first good
   * delivery; a generation counter keeps a stale subscription from delivering. A reopened
   * subscription receives the current state, so rows that arrived meanwhile are delivered.
   */
  subscribePending(entity: string, onChange: (rows: CommandRow[]) => void): () => void {
    const query = this.commandQuery(entity, { where: { status: "pending" } });
    let stopped = false;
    let generation = 0;
    let failures = 0;
    let current: { close(): void } | undefined;
    let timer: unknown;
    const closeCurrent = () => {
      try {
        current?.close();
      } catch {
        // best effort
      }
      current = undefined;
    };
    const fail = (mine: number, error: unknown) => {
      this.log("ic.store.subscription_error", { entity, errorClass: className(error) });
      if (stopped || mine !== generation) return;
      generation++;
      closeCurrent();
      const wait = this.backoffMs[Math.min(failures, this.backoffMs.length - 1)]!;
      failures++;
      timer = this.timers.set(open, wait);
    };
    const open = () => {
      timer = undefined;
      if (stopped) return;
      const mine = ++generation;
      try {
        current = (this.db as any).subscribeQuery(query, (payload: any) => {
          if (stopped || mine !== generation) return;
          if (payload?.type === "error" || payload?.error) return fail(mine, payload.error);
          let rows: CommandRow[];
          try {
            rows = ((payload?.data?.[entity] ?? []) as Record<string, any>[]).map((x) => this.toRow(entity, x));
          } catch (e) {
            this.log("ic.store.subscription_row_error", { entity, errorClass: className(e) });
            return;
          }
          failures = 0;
          try {
            onChange(rows);
          } catch (e) {
            this.log("ic.store.subscription_handler_error", { entity, errorClass: className(e) });
          }
        });
      } catch (e) {
        fail(mine, e);
        return;
      }
      // A synchronous error delivered during subscribeQuery already moved the generation.
      if (mine !== generation) closeCurrent();
    };
    open();
    return () => {
      stopped = true;
      generation++;
      if (timer !== undefined) this.timers.clear(timer);
      timer = undefined;
      closeCurrent();
    };
  }

  async getSchedule(name: string): Promise<ScheduleRow | null> {
    const r = await this.query({ icSchedules: { $: { where: { name } } } });
    const x = r.icSchedules?.[0];
    if (!x) return null;
    return {
      name: x.name,
      schedule: x.schedule,
      timezone: x.timezone ?? null,
      nextRunAt: x.nextRunAt,
      lastRunAt: x.lastRunAt ?? null,
    };
  }

  private toCronRun(x: Record<string, any>): CronRunRow {
    return {
      id: x.id,
      key: x.key,
      name: x.name,
      scheduledFor: x.scheduledFor,
      status: x.status,
      availableAt: x.availableAt,
      attempts: x.attempts ?? 0,
      errorCode: x.errorCode ?? null,
      createdAt: x.createdAt,
      finishedAt: x.finishedAt ?? null,
    };
  }

  async loadCronRun(id: string): Promise<CronRunRow | null> {
    const r = await this.query({ icRuns: { $: { where: { id } } } });
    const x = r.icRuns?.[0];
    return x ? this.toCronRun(x) : null;
  }

  async listDueCronRuns(until: number, limit: number): Promise<CronRunRow[]> {
    const r = await this.query({
      icRuns: {
        $: {
          where: { status: { $in: ["pending", "running"] }, availableAt: { $lte: until } },
          order: { availableAt: "asc" },
          limit,
        },
      },
    });
    return (r.icRuns ?? []).map((x) => this.toCronRun(x));
  }

  async readLock(slot: string): Promise<{ heartbeatAt: number } | null> {
    const r = await this.query({ icWorker: { $: { where: { slot } } } });
    const x = r.icWorker?.[0];
    return x ? { heartbeatAt: x.heartbeatAt } : null;
  }

  /** Entities this store serves (the command entities given at construction). */
  get commandEntities(): readonly string[] {
    return this.entities;
  }
}
