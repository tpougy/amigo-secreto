// Replay model mirrors openworkflow/dist/worker/execution.js (openworkflow 0.11.0),
// Copyright OpenWorkflow contributors, licensed under Apache-2.0: completed steps
// are memoized by name and return their stored output; new steps execute.
// Unlike OpenWorkflow, steps that write return `commit`/`done`, and the business
// chunks are applied in the same transaction that creates the step row, so the
// deterministic step id makes each write apply exactly once.
import { COMMIT, isCommitResult, type CommitResult, type HandlerDef, type RunCtx, type StepCtx, type StepFn } from "./handler-def";
import { StepHistory } from "./history";
import { runKeyFor, stepId } from "./ids";
import {
  StoreExistsError,
  StoreMissingError,
  StoreTransientError,
  type CommandRow,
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

/** Max business operations in a single commit/done. */
export const MAX_COMMIT_OPS = 500;
/** A buffered phase is written alone only after this long without a commit. */
export const PHASE_BUFFER_MS = 300;
/** Engine-level code for anything that is not a declared handler error. */
export const UNEXPECTED = "UNEXPECTED";
const END = "$end";

export class CommitTooLargeError extends Error {}
export class NonJsonOutputError extends Error {}
export class NonDeterminismError extends Error {}
export class CommitOutsideStepError extends Error {}
export class NotImplementedYetError extends Error {}

/** Thrown by `s.fail(code)`; not an Error so generic `catch (e: Error)` code is less likely to swallow it. */
class FailSignal {
  constructor(readonly code: string) {}
}
/** Unwinds the user's `run` once this execution has an outcome. */
class Halt {}

type TerminalOutcome = NonNullable<StepRow["outcome"]>;

const TERMINAL_STATUS = new Set(["done", "failed", "cancelled"]);
const defaultTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export async function execute(o: ExecuteOptions): Promise<Outcome> {
  const ex = new Execution(o);
  try {
    const out = await ex.start();
    if (o.devReplayTwice && isTerminal(out)) await ex.replayCheck();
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

/** The row fields that mirror a terminal outcome (the `$end` row is the source of truth). */
function projection(t: TerminalOutcome, finishedAt: number): Record<string, unknown> {
  const data: Record<string, unknown> = { status: t.status };
  if (t.status === "done") data.result = t.result ?? null;
  if (t.status === "failed") data.errorCode = t.errorCode ?? UNEXPECTED;
  data.finishedAt = finishedAt;
  data.phase = null;
  return data;
}

type Recovery = { applied: StepRow; via: "exists" | "transient" } | { outcome: Outcome };

class Execution {
  private readonly entity: string;
  private row!: CommandRow;
  private runKey!: string;
  private history!: StepHistory;
  /** Set once this execution has an outcome; later steps and phase writes are dropped. */
  private halted: Outcome | null = null;
  /** Set when the terminal write starts: no more phase writes from this execution. */
  private finishing = false;
  private pendingPhase: string | undefined;
  private timer: unknown;
  private phaseWrite: Promise<void> = Promise.resolve();
  private readonly timers: Timers;
  // replay-check mode (devReplayTwice)
  private replayOnly = false;
  private replayEnd: StepRow | undefined;
  private nondeterministicStep: string | undefined;

  constructor(private readonly o: ExecuteOptions) {
    this.entity = o.def.command.entity;
    this.timers = o.timers ?? defaultTimers;
  }

  private get owner(): string {
    return `${this.entity}:${this.row.id}`;
  }

  private log(ev: string, f: Record<string, unknown> = {}): void {
    this.o.log(ev, { entity: this.entity, command: this.o.row.id, ...f });
  }

  private gone(reason: string): Outcome {
    this.log("ic.gone", { reason });
    return { kind: "gone" };
  }

  // ---- start -------------------------------------------------------------

  async start(): Promise<Outcome> {
    const { store, def } = this.o;
    let row: CommandRow | null;
    let steps: StepRow[];
    try {
      row = await store.loadCommand(this.entity, this.o.row.id);
      if (!row) return this.gone("missing");
      // A sibling may already have marked it failed/cancelled: never touch it.
      if (TERMINAL_STATUS.has(row.status)) return this.gone("terminal");
      this.row = row;
      this.runKey = runKeyFor(this.entity, row.id, row.createdAt);
      steps = await store.listSteps(this.runKey);
    } catch (e) {
      return this.stepError(e, null);
    }
    this.history = new StepHistory(steps);
    const end = this.history.end();
    if (end) return this.reproject(end);

    const data: Record<string, unknown> = { status: "running" };
    if (this.o.version !== undefined) data.version = this.o.version;
    if (row.deadlineAt == null && def.command.deadlineMs != null) data.deadlineAt = this.o.now() + def.command.deadlineMs;
    try {
      await store.transact([{ op: "updateCommand", entity: this.entity, id: row.id, data }]);
    } catch (e) {
      if (e instanceof StoreMissingError) return this.gone("missing");
      return this.stepError(e, null);
    }
    this.row = { ...row, ...data } as CommandRow;
    return this.runHandler();
  }

  /** Rewrites the stored terminal outcome onto the row and returns it, running nothing. */
  private async reproject(end: StepRow): Promise<Outcome> {
    const t = end.outcome!;
    try {
      await this.o.store.transact([
        { op: "updateCommand", entity: this.entity, id: this.row.id, data: projection(t, end.createdAt) },
      ]);
    } catch (e) {
      if (e instanceof StoreMissingError) return this.gone("missing");
      // Best effort: the scheduler's periodic scan repairs the projection later.
      this.log("ic.reproject_error", { errorClass: className(e) });
    }
    this.halted = outcomeOf(t);
    return this.halted;
  }

  // ---- run ---------------------------------------------------------------

  private async runHandler(): Promise<Outcome> {
    let ret: unknown;
    try {
      ret = await this.o.def.run(this.runCtx(), this.row.args);
    } catch (e) {
      if (this.halted) return this.halted;
      if (e instanceof FailSignal) return this.failWithCode(e.code, null);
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
      command: this.row,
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
    const notYet = (): never => {
      throw new NotImplementedYetError();
    };
    return {
      ...this.stepCtx(),
      steps,
      step: (name: string, fn: StepFn, ...args: any[]) => this.runStep(name, fn, args),
      sleep: async () => notYet(),
      schedule: { after: notYet, cancel: notYet },
    };
  }

  private halt(outcome: Outcome): Halt {
    this.halted ??= outcome;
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

    let ret: unknown;
    try {
      ret = await fn(this.stepCtx(), ...args);
    } catch (e) {
      if (e instanceof Halt) throw e;
      if (e instanceof FailSignal) throw this.halt(await this.failWithCode(e.code, name));
      throw this.halt(this.stepError(e, name));
    }
    // A parallel branch reached an outcome while this step ran: drop its write.
    if (this.halted) throw new Halt();
    if (isCommitResult(ret)) {
      if (ret[COMMIT] === "done") throw this.halt(await this.done(name, ret.ops, ret.output));
      return this.commit(name, ret.ops, ret.output);
    }
    return this.plain(name, ret);
  }

  // ---- step writes -------------------------------------------------------

  private stepRow(name: string, output: unknown, extra: Partial<StepRow> = {}): StepRow {
    return {
      id: stepId(this.runKey, name),
      runKey: this.runKey,
      owner: this.owner,
      name,
      output,
      createdAt: this.o.now(),
      ...extra,
    };
  }

  /** Resolves a failed step-write transact into "already applied" or an outcome. */
  private async recover(err: unknown, id: string, name: string | null): Promise<Recovery> {
    const { store } = this.o;
    try {
      if (err instanceof StoreExistsError || err instanceof StoreTransientError) {
        const s = await store.getStep(id);
        if (s) return { applied: s, via: err instanceof StoreExistsError ? "exists" : "transient" };
        // Exists but no step row: a business `create` collided; that is a step error.
        return { outcome: this.stepError(err, name) };
      }
      if (err instanceof StoreMissingError) {
        const c = await store.loadCommand(this.entity, this.row.id);
        if (!c) return { outcome: this.gone("missing") };
        // A business update without upsert hit a missing entity.
        return { outcome: this.stepError(err, name) };
      }
    } catch (readErr) {
      return { outcome: this.stepError(readErr, name) };
    }
    return { outcome: this.stepError(err, name) };
  }

  /** Memoizes a step that does not write: "at least once", like OpenWorkflow. */
  private async plain(name: string, value: unknown): Promise<unknown> {
    let output: unknown;
    try {
      output = toJsonOutput(value);
    } catch (e) {
      throw this.halt(this.stepError(e, name));
    }
    const row = this.stepRow(name, output);
    try {
      await this.o.store.transact([{ op: "createStep", row }]);
      return output;
    } catch (e) {
      const r = await this.recover(e, row.id, name);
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
      throw this.halt(this.stepError(e, name));
    }
    await this.phaseWrite;
    const guard: Record<string, unknown> = { attempts: this.row.attempts };
    const phase = this.takePhase();
    if (phase !== undefined) guard.phase = phase;
    const row = this.stepRow(name, output);
    const tx: EngineOp[] = [
      ...ops.map((chunk): EngineOp => ({ op: "business", chunk })),
      { op: "createStep", row },
      { op: "updateCommand", entity: this.entity, id: this.row.id, data: guard },
    ];
    try {
      await this.o.store.transact(tx);
      return output;
    } catch (e) {
      const r = await this.recover(e, row.id, name);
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
      return this.stepError(e, name);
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
   * The single terminal write: optional business chunks (done only), the step row,
   * the row projection (existence guard) and the `$end` row, all in one transact.
   * `$end` can be created once, so `failed` never overwrites `done` and vice versa.
   * Task 5 extends this (error text code, unique release, onFailure chunks).
   */
  private async terminal(t: TerminalOutcome, name: string | null, business: unknown[]): Promise<Outcome> {
    // Stop the phase buffer before awaiting an in-flight phase write, so a timer
    // firing during that await cannot chain a write that lands after the terminal.
    this.finishing = true;
    this.discardPhase();
    await this.phaseWrite;
    const now = this.o.now();
    const end = this.stepRow(END, name ? { step: name } : null, { outcome: t });
    const tx: EngineOp[] = business.map((chunk): EngineOp => ({ op: "business", chunk }));
    if (name && t.status === "done") tx.push({ op: "createStep", row: this.stepRow(name, t.result) });
    tx.push({ op: "updateCommand", entity: this.entity, id: this.row.id, data: projection(t, now) });
    tx.push({ op: "createStep", row: end });
    let outcome: Outcome;
    try {
      await this.o.store.transact(tx);
      outcome = outcomeOf(t);
    } catch (e) {
      const r = await this.recover(e, end.id, name);
      if ("outcome" in r) return (this.halted ??= r.outcome);
      // Another execution (or our lost response) wrote the terminal; a concurrent
      // executor may have rewritten `running` since, so re-project on Exists.
      outcome = r.via === "exists" ? await this.reproject(r.applied) : outcomeOf(r.applied.outcome!);
    }
    this.halted ??= outcome;
    this.log("ic.terminal", { status: outcome.kind, code: outcome.kind === "failed" ? outcome.code : undefined });
    return outcome;
  }

  /** Placeholder until Task 5 (attempts, backoff, exhaustion -> failed). */
  private stepError(e: unknown, name: string | null): Outcome {
    this.log("ic.step_error", { step: name, errorClass: className(e) });
    return { kind: "retry", at: this.o.now(), code: UNEXPECTED };
  }

  // ---- phase buffer ------------------------------------------------------

  private progress(phase: string): void {
    if (this.halted || this.finishing || this.replayOnly) return;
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
    if (this.halted || this.finishing) return;
    const phase = this.takePhase();
    if (phase === undefined) return;
    const op: EngineOp = { op: "updateCommand", entity: this.entity, id: this.row.id, data: { phase } };
    this.phaseWrite = this.phaseWrite.then(() =>
      this.o.store.transact([op]).catch((e) => this.log("ic.phase_write_error", { errorClass: className(e) })),
    );
  }

  dispose(): void {
    this.discardPhase();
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
      await this.o.def.run(rx.runCtx(), this.row.args);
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
