// Replay model mirrors openworkflow/dist/worker/execution.js (openworkflow 0.11.0),
// Copyright OpenWorkflow contributors, licensed under Apache-2.0: completed steps
// are memoized by name and return their stored output; new steps execute.
// Unlike OpenWorkflow, steps that write return `commit`/`done`, and the business
// chunks are applied in the same transaction that creates the step row, so the
// deterministic step id makes each write apply exactly once.
import {
  COMMIT,
  isCommitResult,
  type CommitResult,
  type CronDef,
  type HandlerDef,
  type RunCtx,
  type StepCtx,
  type StepFn,
} from "./handler-def";
import { DEFAULT_EXPIRED_MESSAGE } from "../define/types";
import { CommandDefinitionError, CommandResultError } from "../errors";
import { alarm, type Alarm } from "./discovery";
import { StepHistory } from "./history";
import { runKeyFor, scheduledId, stepId, stepKey } from "./ids";
import { backoffMs, parseDuration } from "./retry";
import {
  StoreExistsError,
  StoreMissingError,
  StoreTransientError,
  StoreUniqueError,
  type CommandRow,
  type CronRunRow,
  type EngineOp,
  type StepRow,
  type Store,
} from "./store";

export type Outcome =
  | { kind: "done"; result: unknown }
  | { kind: "failed"; code: string }
  | { kind: "cancelled" }
  | { kind: "retry"; at: number; code: string }
  | { kind: "sleep"; until: number }
  | { kind: "gone" };

export type Timers = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };

export type ExecuteOptions = {
  store: Store;
  def: HandlerDef;
  row: CommandRow;
  db: unknown;
  now(): number;
  log(ev: string, f: Record<string, unknown>): void;
  devReplayTwice?: boolean;
  /** Informative handler version written on the row at start. */
  version?: string;
  /** Injectable timers for the phase buffer (tests). */
  timers?: Timers;
};

export type ExecuteCronOptions = Omit<ExecuteOptions, "def" | "row" | "version"> & {
  cron: CronDef;
  row: CronRunRow;
};

/** Max business operations in a single commit/done. */
export const MAX_COMMIT_OPS = 500;
/** A buffered phase is written alone only after this long without a commit. */
export const PHASE_BUFFER_MS = 300;
/** Engine-level code for anything that is not a declared handler error. */
export const UNEXPECTED = "UNEXPECTED";
/** Engine-level code for a command past its deadline or too old to start. */
export const EXPIRED = "EXPIRED";
/** `maxQueueAgeMs` when the declaration leaves it undefined. */
export const DEFAULT_MAX_QUEUE_AGE_MS = 3_600_000;
const END = "$end";

export class CommitTooLargeError extends Error {}
export class NonJsonOutputError extends Error {}
export class NonDeterminismError extends Error {}
export class CommitOutsideStepError extends Error {}

/** Thrown by `s.fail(code)`; not an Error so generic `catch (e: Error)` code is less likely to swallow it. */
class FailSignal {
  constructor(readonly code: string) {}
}
/** Unwinds the user's `run` once this execution has an outcome. */
class Halt {}

type TerminalOutcome = NonNullable<StepRow["outcome"]>;

const TERMINAL_STATUS = new Set(["done", "failed", "cancelled"]);
/** Ops built by `ctx.schedule.*`: passed to the store as engine ops, not as business chunks. */
const engineOps = new WeakSet<object>();
function txOp(chunk: unknown): EngineOp {
  return typeof chunk === "object" && chunk !== null && engineOps.has(chunk)
    ? (chunk as EngineOp)
    : { op: "business", chunk };
}
const defaultTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** The row an execution reads and writes: a command, or a cron run (icRuns). */
type OwnerRow = Pick<CommandRow, "id" | "status" | "attempts" | "createdAt"> & Partial<CommandRow>;

/**
 * Where an execution keeps its state. Commands write their own row; cron runs write
 * an icRuns row. Steps, replay, retry and the `$end` fence are shared.
 */
type Owner = {
  /** `icSteps.owner`. */
  label: string;
  logFields: Record<string, unknown>;
  /** Whether `ctx.progress` writes a `phase` (icRuns has no phase). */
  tracksPhase: boolean;
  runKey(row: OwnerRow): string;
  load(): Promise<OwnerRow | null>;
  /** Always upsert:false. */
  update(data: Record<string, unknown>): EngineOp;
  /** The row fields that mirror a terminal outcome (the `$end` row is the source of truth). */
  projection(t: TerminalOutcome, finishedAt: number): Record<string, unknown>;
};

type CoreOptions = Omit<ExecuteOptions, "row"> & { row: OwnerRow; owner: Owner };

function commandOwner(store: Store, def: HandlerDef, row: CommandRow): Owner {
  const entity = def.command.entity;
  return {
    label: `${entity}:${row.id}`,
    logFields: { entity, command: row.id },
    tracksPhase: true,
    runKey: (r) => runKeyFor(entity, r.id, r.createdAt),
    load: () => store.loadCommand(entity, row.id),
    update: (data) => ({ op: "updateCommand", entity, id: row.id, data }),
    projection: (t, finishedAt) => {
      const data: Record<string, unknown> = { status: t.status };
      if (t.status === "done") {
        data.result = t.result ?? null;
        // Clear the bookkeeping left by earlier retries.
        data.errorCode = null;
        data.error = null;
      }
      if (t.status === "failed") {
        const code = t.errorCode ?? UNEXPECTED;
        const { errors, defaultErrorMessage, expiredMessage } = def.command;
        data.errorCode = code;
        data.error =
          code === EXPIRED
            ? (expiredMessage ?? DEFAULT_EXPIRED_MESSAGE)
            : Object.hasOwn(errors, code)
              ? errors[code]
              : defaultErrorMessage;
      }
      if (t.status === "cancelled") {
        // No error code on a cancelled row (the front shows CANCELLED); drop retry leftovers.
        data.errorCode = null;
        data.error = null;
      }
      data.finishedAt = finishedAt;
      data.phase = null;
      return data;
    },
  };
}

/** icRuns fields the engine writes; anything else (phase, version, deadlineAt) is dropped. */
const CRON_RUN_FIELDS = ["status", "availableAt", "attempts", "errorCode", "finishedAt"] as const;

function cronOwner(store: Store, cron: CronDef, row: CronRunRow): Owner {
  return {
    label: `icRuns:${row.id}`,
    logFields: { cron: cron.name, run: row.id },
    tracksPhase: false,
    // Spec 5.1: a cron run's runKey is the run id itself.
    runKey: (r) => r.id,
    load: () => store.loadCronRun(row.id),
    update: (data) => {
      const picked: Partial<CronRunRow> = {};
      for (const k of CRON_RUN_FIELDS) if (k in data) (picked as Record<string, unknown>)[k] = data[k];
      return { op: "updateCronRun", id: row.id, data: picked };
    },
    projection: (t, finishedAt) => ({
      status: t.status,
      errorCode: t.status === "done" ? null : (t.errorCode ?? UNEXPECTED),
      finishedAt,
    }),
  };
}

/** A cron seen as a handler with no declared errors, no deadline and no queue age. */
function cronHandlerDef(cron: CronDef): HandlerDef {
  return {
    command: { name: cron.name, entity: "icRuns", errors: {}, defaultErrorMessage: "", maxQueueAgeMs: null },
    retry: cron.retry,
    steps: cron.steps,
    run: (ctx) => cron.run(ctx),
  };
}

export function execute(o: ExecuteOptions): Promise<Outcome> {
  return executeCore({ ...o, owner: commandOwner(o.store, o.def, o.row) });
}

/** Runs one cron run through the same machinery; runKey = run id, terminal on icRuns. */
export function executeCron(o: ExecuteCronOptions): Promise<Outcome> {
  const { cron, ...rest } = o;
  return executeCore({ ...rest, def: cronHandlerDef(cron), owner: cronOwner(o.store, cron, o.row) });
}

async function executeCore(o: CoreOptions): Promise<Outcome> {
  const ex = new Execution(o);
  try {
    const out = await ex.start();
    // A terminal decided before `run` (cancelled/expired at start) has nothing to replay.
    // Nor does one written by the deadline watchdog: the user's code never finished (R12).
    if (o.devReplayTwice && isTerminal(out) && !ex.endedBeforeRun && !ex.watchdogFired) await ex.replayCheck();
    return out;
  } finally {
    ex.dispose();
  }
}

function isTerminal(o: Outcome): boolean {
  return o.kind === "done" || o.kind === "failed" || o.kind === "cancelled";
}

function className(e: unknown): string {
  if (e instanceof FailSignal) return "FailSignal";
  if (typeof e === "object" && e !== null) return e.constructor?.name ?? "Object";
  return typeof e;
}

/** JSON round-trip like OpenWorkflow (Date -> ISO string); BigInt, functions and symbols are refused. */
export function toJsonOutput(x: unknown): unknown {
  if (x === undefined) return null;
  let s: string | undefined;
  try {
    s = JSON.stringify(x, (_k, v) => {
      const t = typeof v;
      if (t === "bigint" || t === "function" || t === "symbol") {
        throw new NonJsonOutputError(`step output contains a ${t}`);
      }
      return v;
    });
  } catch (e) {
    if (e instanceof NonJsonOutputError) throw e;
    throw new NonJsonOutputError("step output is not JSON-serializable");
  }
  return s === undefined ? null : JSON.parse(s);
}

function outcomeOf(t: TerminalOutcome): Outcome {
  if (t.status === "done") return { kind: "done", result: t.result ?? null };
  if (t.status === "failed") return { kind: "failed", code: t.errorCode ?? UNEXPECTED };
  return { kind: "cancelled" };
}

type Recovery = { applied: StepRow; via: "exists" | "transient" } | { outcome: Outcome };

class Execution {
  private row!: OwnerRow;
  private runKey!: string;
  private history!: StepHistory;
  /** Set once this execution has an outcome; later steps and phase writes are dropped. */
  private halted: Outcome | null = null;
  /** Set when the terminal write starts: no more phase writes from this execution. */
  private finishing = false;
  /**
   * Set when the deadline watchdog fires (R12): the user's code may still be running (a
   * hung step, an endless loop between steps), but nothing it does is written any more.
   */
  private closed = false;
  get watchdogFired(): boolean {
    return this.closed;
  }
  private watchdog: Alarm | undefined;
  /** Resolves with the watchdog's outcome; never resolves if the watchdog does not fire. */
  private watchdogDone: Promise<Outcome> | undefined;
  /**
   * Which terminal this execution is currently trying to write. A step error while
   * recovering it escalates: done/cancelled -> full failure terminal; full failure ->
   * minimal failure (no onFailure chunks); minimal failure -> plain retry.
   */
  private terminalMode: "done" | "cancelled" | "failed" | "minimal" | null = null;
  private pendingPhase: string | undefined;
  private timer: unknown;
  private phaseWrite: Promise<void> = Promise.resolve();
  private readonly timers: Timers;
  // replay-check mode (devReplayTwice)
  private replayOnly = false;
  private replayEnd: StepRow | undefined;
  private nondeterministicStep: string | undefined;
  /** Set when the first uncached step of this execution passed the between-steps gate. */
  private stepsStarted = false;
  /** The terminal was decided at start, before `run` was called. */
  endedBeforeRun = false;

  constructor(private readonly o: CoreOptions) {
    this.timers = o.timers ?? defaultTimers;
  }

  private log(ev: string, f: Record<string, unknown> = {}): void {
    this.o.log(ev, { ...this.o.owner.logFields, ...f });
  }

  private gone(reason: string): Outcome {
    this.log("ic.gone", { reason });
    return { kind: "gone" };
  }

  // ---- start -------------------------------------------------------------

  async start(): Promise<Outcome> {
    const { store, def, owner } = this.o;
    let row: OwnerRow | null;
    let steps: StepRow[];
    try {
      row = await owner.load();
      if (!row) return this.gone("missing");
      // A sibling may already have marked it failed/cancelled: never touch it.
      if (TERMINAL_STATUS.has(row.status)) return this.gone("terminal");
      this.row = row;
      this.runKey = owner.runKey(row);
      steps = await store.listSteps(this.runKey);
    } catch (e) {
      return this.startError(e, false);
    }
    this.history = new StepHistory(steps);
    const end = this.history.end();
    if (end) return this.reproject(end);

    const early = this.beforeRun(row);
    if (early) {
      this.endedBeforeRun = true;
      return early;
    }

    const data: Record<string, unknown> = { status: "running" };
    if (this.o.version !== undefined) data.version = this.o.version;
    if (row.deadlineAt == null && def.command.deadlineMs != null) data.deadlineAt = this.o.now() + def.command.deadlineMs;
    try {
      await store.transact([owner.update(data)]);
    } catch (e) {
      if (e instanceof StoreMissingError) return this.gone("missing");
      return this.startError(e, true);
    }
    this.row = { ...row, ...data } as OwnerRow;
    return this.runHandler();
  }

  /** Cancellation, deadline and queue age, checked before `run` is called. */
  private beforeRun(row: OwnerRow): Promise<Outcome> | null {
    const now = this.o.now();
    if (row.cancelRequested === true) return this.cancel(null);
    if (row.deadlineAt != null && now >= row.deadlineAt) return this.expire(null, "deadline");
    const maxAge =
      this.o.def.command.maxQueueAgeMs === undefined ? DEFAULT_MAX_QUEUE_AGE_MS : this.o.def.command.maxQueueAgeMs;
    // Queue age only before the first start: a running row is in a retry, sleep or replay.
    if (row.status !== "running" && maxAge != null && now - (row.runAt ?? row.createdAt) > maxAge) {
      return this.expire(null, "queue_age");
    }
    return null;
  }

  /**
   * Error on the initial read or on the `running` write: retry with backoff without
   * counting an attempt (no step ran). A non-transient refusal of the `running` write
   * counts like a step error, so it cannot loop forever.
   */
  private async startError(e: unknown, rowKnown: boolean): Promise<Outcome> {
    if (rowKnown && !(e instanceof StoreTransientError)) return this.stepError(e, null);
    this.log("ic.start_error", { errorClass: className(e) });
    const attempts = (this.row ?? this.o.row).attempts;
    const at = this.o.now() + backoffMs(this.o.def.retry, attempts + 1);
    // The availableAt write needs the row; when the read itself failed, only `at` is returned.
    if (rowKnown) {
      const out = await this.writeRetry({ availableAt: at, errorCode: UNEXPECTED });
      if (out) return out;
    }
    return { kind: "retry", at, code: UNEXPECTED };
  }

  /** Rewrites the stored terminal outcome onto the row and returns it, running nothing. */
  private async reproject(end: StepRow): Promise<Outcome> {
    const t = end.outcome!;
    try {
      await this.o.store.transact([this.o.owner.update(this.o.owner.projection(t, end.createdAt))]);
    } catch (e) {
      if (e instanceof StoreMissingError) return this.gone("missing");
      // Best effort: the scheduler's periodic scan repairs the projection later.
      this.log("ic.reproject_error", { errorClass: className(e) });
    }
    this.halted = outcomeOf(t);
    return this.halted;
  }

  // ---- run ---------------------------------------------------------------

  /**
   * Runs `run` racing the deadline watchdog (R12): at `deadlineAt` the watchdog writes the
   * EXPIRED terminal (`$end` fences it against a concurrent done) and the execution returns
   * without waiting for the user's code, whose later writes are all dropped (`closed`).
   */
  private runHandler(): Promise<Outcome> {
    const deadline = this.row.deadlineAt;
    if (deadline == null) return this.runUserCode();
    let resolve!: (o: Outcome) => void;
    const watchdogDone = new Promise<Outcome>((r) => (resolve = r));
    this.watchdogDone = watchdogDone;
    this.watchdog = alarm(this.timers, this.o.now, deadline, () => void this.onDeadline().then(resolve));
    const user = this.runUserCode().then((out) => (this.closed ? watchdogDone : out));
    return Promise.race([user, watchdogDone]);
  }

  private async onDeadline(): Promise<Outcome> {
    // A terminal write already in flight (done/failed/cancelled) wins; so does an outcome.
    if (this.halted) return this.halted;
    if (this.finishing) return new Promise<Outcome>(() => {});
    this.closed = true;
    this.discardPhase();
    this.log("ic.expired", { step: null, reason: "deadline_watchdog" });
    return this.terminal({ status: "failed", errorCode: EXPIRED }, null, [], false, true);
  }

  private async runUserCode(): Promise<Outcome> {
    let ret: unknown;
    try {
      ret = await this.o.def.run(this.runCtx(), this.row.args ?? {});
    } catch (e) {
      if (this.halted) return this.halted;
      if (e instanceof FailSignal) return this.failWithCode(e.code, null);
      const def = this.definitionProblem(e, null);
      if (def) return def;
      return this.stepError(e, null);
    }
    if (this.halted) return this.halted;
    // `run` finished without a terminal step: implicit done.
    if (isCommitResult(ret)) {
      if (ret[COMMIT] === "commit") return this.definitionError(new CommitOutsideStepError(), null);
      return this.done(null, ret.ops, ret.output);
    }
    return this.done(null, [], ret);
  }

  private stepCtx(): StepCtx {
    return {
      db: this.o.db,
      // A cron run has no command; its context type omits `command`.
      command: this.row as CommandRow,
      done: (ops, result): CommitResult => ({ [COMMIT]: "done", ops, output: result }),
      commit: (ops, output): CommitResult => ({ [COMMIT]: "commit", ops, output }),
      fail: (code): never => {
        throw new FailSignal(code);
      },
      progress: (phase) => this.progress(phase),
    };
  }

  private runCtx(): RunCtx {
    const steps: RunCtx["steps"] = {};
    for (const [name, fn] of Object.entries(this.o.def.steps)) {
      steps[name] = (...args: any[]) => this.runStep(name, fn, args);
    }
    return {
      ...this.stepCtx(),
      steps,
      step: (name: string, fn: StepFn, ...args: any[]) => this.runStep(name, fn, args),
      sleep: (d) => this.sleep(d),
      schedule: {
        after: (when, cmd, args, o) => {
          const now = this.o.now();
          const runAt = when instanceof Date ? when.getTime() : now + parseDuration(when);
          const op: EngineOp = {
            op: "createCommand",
            entity: cmd.entity,
            id: scheduledId(this.runKey, o.key),
            data: { ...args, status: "scheduled", runAt, createdAt: now, attempts: 0 },
          };
          engineOps.add(op);
          return op;
        },
        cancel: (cmd, o) => {
          const op: EngineOp = {
            op: "updateCommand",
            entity: cmd.entity,
            id: scheduledId(this.runKey, o.key),
            data: { cancelRequested: true },
          };
          engineOps.add(op);
          return op;
        },
      },
    };
  }

  private halt(outcome: Outcome): Halt {
    // After the watchdog fired, the user's side only unwinds: the watchdog owns the outcome.
    if (!this.closed) this.halted ??= outcome;
    return new Halt();
  }

  private async runStep(base: string, fn: StepFn, args: unknown[]): Promise<unknown> {
    if (this.halted) throw new Halt();
    const name = this.history.resolveName(base);
    // Replay check: the step that produced the terminal halts whether or not it has a
    // step row (failed terminals record only `$end`).
    if (this.replayOnly) {
      const endStep = (this.replayEnd?.output as { step?: string } | null | undefined)?.step;
      if (endStep === name) throw this.halt(outcomeOf(this.replayEnd!.outcome!));
    }
    const cached = this.history.cached(name);
    if (cached) return cached.output;
    if (this.replayOnly) {
      this.nondeterministicStep = name;
      throw this.halt({ kind: "gone" });
    }
    const stop = await this.gate(name);
    if (stop) throw this.halt(stop);
    if (this.halted || this.closed) throw new Halt();

    let ret: unknown;
    try {
      ret = await fn(this.stepCtx(), ...args);
    } catch (e) {
      if (e instanceof Halt || this.closed) throw new Halt();
      if (e instanceof FailSignal) throw this.halt(await this.failWithCode(e.code, name));
      const def = this.definitionProblem(e, name);
      if (def) throw this.halt(await def);
      throw this.halt(await this.stepError(e, name));
    }
    // A parallel branch reached an outcome (or the watchdog fired) while this step ran: drop its write.
    if (this.halted || this.closed) throw new Halt();
    if (isCommitResult(ret)) {
      if (ret[COMMIT] === "done") throw this.halt(await this.done(name, ret.ops, ret.output));
      return this.commit(name, ret.ops, ret.output);
    }
    return this.plain(name, ret);
  }

  /**
   * Between steps: deadline (local clock) and cancellation (re-reads the row). The
   * first uncached step of an execution skips the read: `start` just checked it.
   */
  private async gate(name: string): Promise<Outcome | null> {
    if (this.closed) throw new Halt();
    const first = !this.stepsStarted;
    this.stepsStarted = true;
    if (this.row.deadlineAt != null && this.o.now() >= this.row.deadlineAt) return this.expire(name, "deadline");
    if (first) return null;
    let c: OwnerRow | null;
    try {
      c = await this.o.owner.load();
    } catch (e) {
      return this.stepError(e, name);
    }
    if (!c) return this.gone("missing");
    if (c.cancelRequested === true) return this.cancel(name);
    return null;
  }

  /** Durable sleep: a step row holding `until` plus `availableAt`, in one transact. */
  private async sleep(d: string | number): Promise<void> {
    if (this.halted) throw new Halt();
    const name = this.history.resolveName("sleep");
    const cached = this.history.cached(name);
    if (cached) {
      if (this.replayOnly) return;
      const until = (cached.output as { until: number }).until;
      if (this.o.now() >= until) return;
      throw this.halt({ kind: "sleep", until: this.capAtDeadline(until) });
    }
    if (this.replayOnly) {
      this.nondeterministicStep = name;
      throw this.halt({ kind: "gone" });
    }
    const stop = await this.gate(name);
    if (stop) throw this.halt(stop);
    if (this.halted) throw new Halt();
    let ms: number;
    try {
      ms = parseDuration(d);
    } catch (e) {
      throw this.halt(await this.stepError(e, name));
    }
    let until = this.o.now() + ms;
    await this.phaseWrite;
    if (this.closed) throw new Halt();
    const data: Record<string, unknown> = { availableAt: this.capAtDeadline(until) };
    const phase = this.takePhase();
    if (phase !== undefined) data.phase = phase;
    const row = this.stepRow(name, { until });
    try {
      await this.o.store.transact([
        { op: "createStep", row },
        this.o.owner.update(data),
      ]);
    } catch (e) {
      const r = await this.recover(e, row.key, name);
      if ("outcome" in r) throw this.halt(r.outcome);
      until = (r.applied.output as { until: number }).until;
      if (this.o.now() >= until) return;
    }
    throw this.halt({ kind: "sleep", until: this.capAtDeadline(until) });
  }

  /**
   * A sleep wakes at the latest at `deadlineAt` (R12): the next execution then expires at
   * start. The step row keeps the requested `until`; only the wake-up is capped.
   */
  private capAtDeadline(until: number): number {
    const d = this.row.deadlineAt;
    return d != null && d < until ? d : until;
  }

  // ---- step writes -------------------------------------------------------

  private stepRow(name: string, output: unknown, extra: Partial<StepRow> = {}): StepRow {
    return {
      id: stepId(this.runKey, name),
      key: stepKey(this.runKey, name),
      runKey: this.runKey,
      owner: this.o.owner.label,
      name,
      output,
      createdAt: this.o.now(),
      ...extra,
    };
  }

  /**
   * Resolves a failed step-write transact into "already applied" or an outcome.
   * Exists and Unique are the same fence: the step's unique key (or id) is taken.
   */
  private async recover(err: unknown, key: string, name: string | null, watchdog = false): Promise<Recovery> {
    const { store } = this.o;
    try {
      const fence = err instanceof StoreExistsError || err instanceof StoreUniqueError;
      if (fence || err instanceof StoreTransientError) {
        const s = await store.getStep(key);
        if (s) return { applied: s, via: fence ? "exists" : "transient" };
        // Refused but no step row: a business create/unique collided; that is a step error.
        return { outcome: await this.stepError(err, name, watchdog) };
      }
      if (err instanceof StoreMissingError) {
        const c = await this.o.owner.load();
        if (!c) return { outcome: this.gone("missing") };
        // A business update without upsert hit a missing entity.
        return { outcome: await this.stepError(err, name, watchdog) };
      }
    } catch (readErr) {
      return { outcome: await this.stepError(readErr, name, watchdog) };
    }
    return { outcome: await this.stepError(err, name, watchdog) };
  }

  /** Memoizes a step that does not write: "at least once", like OpenWorkflow. */
  private async plain(name: string, value: unknown): Promise<unknown> {
    let output: unknown;
    try {
      output = toJsonOutput(value);
    } catch (e) {
      throw this.halt(await this.stepError(e, name));
    }
    if (this.closed) throw new Halt();
    const row = this.stepRow(name, output);
    try {
      await this.o.store.transact([{ op: "createStep", row }]);
      return output;
    } catch (e) {
      const r = await this.recover(e, row.key, name);
      if ("outcome" in r) throw this.halt(r.outcome);
      return r.applied.output;
    }
  }

  /** Intermediate write: business chunks + step guard + command-existence guard, once. */
  private async commit(name: string, ops: unknown[], value: unknown): Promise<unknown> {
    if (ops.length > MAX_COMMIT_OPS) {
      throw this.halt(await this.definitionError(new CommitTooLargeError(), name, { count: ops.length }));
    }
    let output: unknown;
    try {
      output = toJsonOutput(value);
    } catch (e) {
      throw this.halt(await this.stepError(e, name));
    }
    await this.phaseWrite;
    if (this.closed) throw new Halt();
    const guard: Record<string, unknown> = { attempts: this.row.attempts };
    const phase = this.takePhase();
    if (phase !== undefined) guard.phase = phase;
    const row = this.stepRow(name, output);
    const tx: EngineOp[] = [
      ...ops.map(txOp),
      { op: "createStep", row },
      this.o.owner.update(guard),
    ];
    try {
      await this.o.store.transact(tx);
      return output;
    } catch (e) {
      const r = await this.recover(e, row.key, name);
      if ("outcome" in r) throw this.halt(r.outcome);
      return r.applied.output;
    }
  }

  private async done(name: string | null, ops: unknown[], value: unknown): Promise<Outcome> {
    if (ops.length > MAX_COMMIT_OPS) {
      return this.definitionError(new CommitTooLargeError(), name, { count: ops.length });
    }
    let result: unknown;
    try {
      result = toJsonOutput(value);
    } catch (e) {
      return await this.stepError(e, name);
    }
    return this.terminal({ status: "done", result }, name, ops);
  }

  /** `s.fail(code)`: undeclared codes become UNEXPECTED. */
  private failWithCode(code: string, name: string | null): Promise<Outcome> {
    if (!Object.hasOwn(this.o.def.command.errors, code)) {
      this.log("ic.unknown_error_code", { step: name, code });
      code = UNEXPECTED;
    }
    return this.terminal({ status: "failed", errorCode: code }, name, []);
  }

  /** Handler definition bug: fails without retry. */
  private definitionError(e: Error, name: string | null, f: Record<string, unknown> = {}): Promise<Outcome> {
    this.log("ic.definition_error", { step: name, errorClass: className(e), ...f });
    return this.terminal({ status: "failed", errorCode: UNEXPECTED }, name, []);
  }

  /**
   * Errors raised by the admin layer for a handler bug (R15): an invalid Standard Schema
   * result, or a `schedule.after` whose unique value cannot be computed. Fail without retry.
   */
  private definitionProblem(e: unknown, name: string | null): Promise<Outcome> | null {
    if (e instanceof CommandResultError) {
      this.log("ic.invalid_result", { step: name, errorClass: className(e), count: e.issues.length });
      return this.terminal({ status: "failed", errorCode: UNEXPECTED }, name, []);
    }
    if (e instanceof CommandDefinitionError) return this.definitionError(e, name);
    return null;
  }

  private expire(name: string | null, reason: "deadline" | "queue_age"): Promise<Outcome> {
    this.log("ic.expired", { step: name, reason });
    return this.terminal({ status: "failed", errorCode: EXPIRED }, name, []);
  }

  private cancel(name: string | null): Promise<Outcome> {
    this.log("ic.cancel_requested", { step: name });
    return this.terminal({ status: "cancelled" }, name, []);
  }

  /** On failed/cancelled, renames the unique value so the key can be requested again. */
  private uniqueRelease(t: TerminalOutcome): Record<string, unknown> {
    const attr = this.o.def.command.uniqueAttr;
    if (!attr || t.status === "done") return {};
    const r = this.row as CommandRow & Record<string, unknown>;
    const value = r[attr] ?? r.uniqueValue;
    if (value == null) return {};
    return { [attr]: `${String(value)}:erro:${this.row.id}` };
  }

  /**
   * The single terminal write: business chunks (done: the step's; failed: `onFailure`'s),
   * the step row (done), the row projection (existence guard, plus the unique release on
   * failed/cancelled) and the `$end` row, all in one transact. `$end` can be created once,
   * so `failed` never overwrites `done` and vice versa.
   */
  private async terminal(
    t: TerminalOutcome,
    name: string | null,
    business: unknown[],
    minimal = false,
    watchdog = false,
  ): Promise<Outcome> {
    // After the watchdog fired, only its own terminal is written.
    if (this.closed && !watchdog) return this.droppedOutcome();
    this.terminalMode = minimal ? "minimal" : t.status;
    if (t.status === "failed" && !minimal && this.o.def.onFailure) {
      try {
        const extra = await this.o.def.onFailure(this.failureInfo(t));
        business = [...business, ...(extra ?? [])];
      } catch (e) {
        if (this.closed && !watchdog) return this.droppedOutcome();
        // The chunks belong in the failure transaction: retry rather than fail without
        // them, until attempts/deadline run out (then the minimal failure terminal).
        this.log("ic.on_failure_error", { step: name, errorClass: className(e) });
        return (this.halted ??= await this.stepError(e, name, watchdog));
      }
      if (this.closed && !watchdog) return this.droppedOutcome();
    }
    // Stop the phase buffer before awaiting an in-flight phase write, so a timer
    // firing during that await cannot chain a write that lands after the terminal.
    this.finishing = true;
    this.discardPhase();
    await this.phaseWrite;
    const now = this.o.now();
    const end = this.stepRow(END, name ? { step: name } : null, { outcome: t });
    const tx: EngineOp[] = business.map(txOp);
    if (name && t.status === "done") tx.push({ op: "createStep", row: this.stepRow(name, t.result) });
    tx.push(this.o.owner.update({ ...this.o.owner.projection(t, now), ...this.uniqueRelease(t) }));
    tx.push({ op: "createStep", row: end });
    let outcome: Outcome;
    let ours = true;
    try {
      await this.o.store.transact(tx);
      outcome = outcomeOf(t);
    } catch (e) {
      const r = await this.recover(e, end.key, name, watchdog);
      if ("outcome" in r) return (this.halted ??= r.outcome);
      // Another execution (or our lost response) wrote the terminal; a concurrent
      // executor may have rewritten `running` since, so re-project on Exists.
      ours = r.via === "transient";
      outcome = r.via === "exists" ? await this.reproject(r.applied) : outcomeOf(r.applied.outcome!);
    }
    this.halted ??= outcome;
    this.log("ic.terminal", { status: outcome.kind, code: outcome.kind === "failed" ? outcome.code : undefined });
    if (ours && outcome.kind === "failed" && this.o.def.afterFailure) {
      try {
        await this.o.def.afterFailure(this.failureInfo({ status: "failed", errorCode: outcome.code }));
      } catch (e) {
        this.log("ic.after_failure_error", { errorClass: className(e) });
      }
    }
    return outcome;
  }

  private failureInfo(t: TerminalOutcome) {
    return { command: this.row as CommandRow, code: t.errorCode ?? UNEXPECTED, db: this.o.db };
  }

  /**
   * A step failed with an exception: count the attempt and back off, or end as
   * failed when attempts are exhausted or the backoff would land past the deadline.
   */
  private async stepError(e: unknown, name: string | null, watchdog = false): Promise<Outcome> {
    this.log("ic.step_error", { step: name, errorClass: className(e) });
    // Once this execution has an outcome, nothing else is written (no backoff after a terminal).
    if (this.halted) return this.halted;
    if (this.closed) {
      if (!watchdog) return this.droppedOutcome();
      // The watchdog's own EXPIRED terminal could not be written: write nothing more; the
      // next pick-up expires at start (beforeRun).
      return { kind: "retry", at: this.o.now() + backoffMs(this.o.def.retry, this.row.attempts + 1), code: EXPIRED };
    }
    const attempts = this.row.attempts + 1;
    const now = this.o.now();
    const at = now + backoffMs(this.o.def.retry, attempts);
    const max = this.o.def.retry.maximumAttempts;
    const deadline = this.row.deadlineAt;
    const expired = deadline != null && now >= deadline;
    const exhausted = (max > 0 && attempts >= max) || (deadline != null && at >= deadline);
    if (expired || exhausted) {
      const t: TerminalOutcome = { status: "failed", errorCode: expired ? EXPIRED : UNEXPECTED };
      switch (this.terminalMode) {
        case null:
        case "done":
        case "cancelled":
          // `$end` is created once, so escalating from a failed done/cancel is safe.
          if (expired) this.log("ic.expired", { step: name, reason: "deadline" });
          return this.terminal(t, name, []);
        case "failed":
          // The full failure terminal keeps failing (e.g. a bad onFailure chunk): drop the chunks.
          this.log("ic.on_failure_dropped", { step: name, code: t.errorCode, errorClass: className(e) });
          return this.terminal(t, name, [], true);
        case "minimal":
          // Even the minimal terminal failed (store trouble): the next pick-up tries again.
          break;
      }
    }
    return this.retry(attempts, at);
  }

  /** Counts an attempt and schedules the next one; never touches `status`. */
  private async retry(attempts: number, at: number): Promise<Outcome> {
    const gone = await this.writeRetry({ attempts, availableAt: at, errorCode: UNEXPECTED });
    if (gone) return gone;
    this.row = { ...this.row, attempts };
    return { kind: "retry", at, code: UNEXPECTED };
  }

  /** upsert:false write of retry fields; returns `gone` when the command was deleted. */
  private async writeRetry(data: Record<string, unknown>): Promise<Outcome | null> {
    try {
      await this.o.store.transact([this.o.owner.update(data)]);
    } catch (e) {
      if (e instanceof StoreMissingError) return this.gone("missing");
      // Best effort: the scheduler still retries at `at`; the row keeps the old values.
      this.log("ic.retry_write_error", { errorClass: className(e) });
    }
    return null;
  }

  // ---- phase buffer ------------------------------------------------------

  private progress(phase: string): void {
    if (this.halted || this.finishing || this.closed || this.replayOnly || !this.o.owner.tracksPhase) return;
    this.pendingPhase = phase;
    if (this.timer === undefined) this.timer = this.timers.set(() => this.flushPhase(), PHASE_BUFFER_MS);
  }

  private takePhase(): string | undefined {
    const p = this.pendingPhase;
    this.pendingPhase = undefined;
    if (this.timer !== undefined) {
      this.timers.clear(this.timer);
      this.timer = undefined;
    }
    return p;
  }

  private discardPhase(): void {
    this.takePhase();
  }

  private flushPhase(): void {
    this.timer = undefined;
    if (this.halted || this.finishing || this.closed) return;
    const phase = this.takePhase();
    if (phase === undefined) return;
    const op = this.o.owner.update({ phase });
    this.phaseWrite = this.phaseWrite.then(() =>
      this.o.store.transact([op]).catch((e) => this.log("ic.phase_write_error", { errorClass: className(e) })),
    );
  }

  /** What the user's side returns after the watchdog fired: replaced by the watchdog's outcome. */
  private droppedOutcome(): Outcome {
    return { kind: "gone" };
  }

  dispose(): void {
    this.discardPhase();
    this.watchdog?.cancel();
  }

  // ---- determinism check -------------------------------------------------

  /** dev only: re-runs `run` in replay mode; any step that would execute is non-determinism. */
  async replayCheck(): Promise<void> {
    const steps = await this.o.store.listSteps(this.runKey);
    const rx = new Execution(this.o);
    rx.row = this.row;
    rx.runKey = this.runKey;
    rx.history = new StepHistory(steps);
    rx.replayOnly = true;
    rx.replayEnd = rx.history.end();
    try {
      await this.o.def.run(rx.runCtx(), this.row.args ?? {});
    } catch {
      // Halts and handler errors are expected here; only new steps matter.
    }
    if (rx.nondeterministicStep !== undefined) {
      const err = new NonDeterminismError(`step "${rx.nondeterministicStep}" ran during replay`);
      this.log("ic.nondeterminism", { step: rx.nondeterministicStep, errorClass: className(err) });
      throw err;
    }
  }
}
