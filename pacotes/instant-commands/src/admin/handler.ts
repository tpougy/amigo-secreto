// `handler()` and `cron()`: typed declarations of the worker code, turned into the engine's
// internal shapes (`HandlerDef`, `CronDef`). Validated when declared (fail fast).
import type { InstantAdminDatabase, InstantSchemaDef } from "@instantdb/admin";
import type { CommandArgs, CommandDecl, CommandErrorCode, CommandResult, CommandSpecV2, DeclaredErrorCode } from "../define/types";
import { uniqueValue } from "../define/unique";
import { nextRun } from "../engine/cron";
import {
  COMMIT,
  type CommitResult,
  type CronDef,
  type HandlerDef,
  type RunCtx,
  type StepFn,
  type TypedHandlerDef,
} from "../engine/handler-def";
import { resolveRetry, type RetryPolicy, type RetryPreset } from "../engine/retry";
import type { CommandRow, EngineOp } from "../engine/store";
import { CommandDefinitionError } from "../errors";
import type { Register } from "./index";

/** The schema registered with `declare module "instant-commands/admin" { interface Register { schema: ... } }`. */
export type RegisteredSchema = Register extends { schema: infer S extends InstantSchemaDef<any, any, any> } ? S : any;
/** The admin db that steps receive (typed with the registered schema). */
export type AdminDb = InstantAdminDatabase<RegisteredSchema>;

/** A declaration, or the name of a command of the registered schema. */
type DeclFor<D> = D extends CommandDecl<any>
  ? D
  : D extends string
    ? RegisteredSchema extends { commands: infer C }
      ? D extends keyof C
        ? C[D]
        : never
      : never
    : never;

/** What `s.commit(ops, output)` returns: `output` becomes the step's value. */
export type Committed<O> = CommitResult & { readonly [COMMIT]: "commit"; readonly output: O };
/** What `s.done(ops, result)` returns: ends the execution with `result`. */
export type Finished<R> = CommitResult & { readonly [COMMIT]: "done"; readonly output: R };

/** The value a step yields to `run`: a commit's output, nothing for `done` (it ends the execution). */
type StepOut<T> = T extends Finished<any> ? never : T extends Committed<infer O> ? O : T;
type Rest<F> = F extends (s: any, ...a: infer A) => any ? A : never;
type Ret<F> = F extends (...a: any[]) => infer R ? StepOut<Awaited<R>> : never;

type CommandRowFor<D> = Omit<CommandRow, "args"> & { args: CommandArgs<DeclFor<D>> };

type BaseCtx = {
  db: AdminDb;
  commit: <O>(ops: unknown[], output: O) => Committed<O>;
  /** Writes `phase`, buffered until the next commit/done (or alone after 300 ms). */
  progress: (phase: string) => void;
};

/** The context of a step of command `D` (a declaration or a command name). */
export type StepCtxFor<D> = BaseCtx & {
  command: CommandRowFor<D>;
  done: (ops: unknown[], result: CommandResult<DeclFor<D>>) => Finished<CommandResult<DeclFor<D>>>;
  /** Ends as `failed` with a declared code, without retry. Use as `return s.fail(...)`. */
  fail: (code: DeclaredErrorCode<DeclFor<D>>) => never;
};
/** Step context of command `D`: `Passo<typeof schema.commands.x>` or `Passo<"x">`. */
export type Passo<D> = StepCtxFor<D>;

export type StepFnFor<D> = (s: StepCtxFor<D>, ...args: any[]) => unknown;

type Extras<S, St> = {
  /** `ctx.steps.<key>(...args)` runs `steps.<key>(s, ...args)` as the durable step `<key>`. */
  steps: { [K in keyof St]: (...a: Rest<St[K]>) => Promise<Ret<St[K]>> };
  /** A one-off durable step named `name`. */
  step<F extends (s: S, ...args: any[]) => unknown>(name: string, fn: F, ...args: Rest<F>): Promise<Ret<F>>;
  /** Durable sleep ("100ms", "5m", ms). */
  sleep(d: string | number): Promise<void>;
  schedule: {
    /** A chunk (for a commit/done) creating a `scheduled` command; the same `key` never duplicates. */
    after<C extends CommandDecl<any>>(when: string | number | Date, cmd: C, args: CommandArgs<C>, o: { key: string }): unknown;
    /** A chunk (for a commit/done) asking the scheduled command of `key` to cancel. */
    cancel(cmd: CommandDecl<any>, o: { key: string }): unknown;
  };
};

export type RunCtxFor<D, St> = StepCtxFor<D> & Extras<StepCtxFor<D>, St>;

export type FailureInfoFor<D> = { command: CommandRowFor<D>; code: CommandErrorCode<DeclFor<D>>; db: AdminDb };

/** A cron step's context: no command, so no `done`/`fail`. */
export type CronStepCtx = BaseCtx;
export type CronStepFn = (s: CronStepCtx, ...args: any[]) => unknown;
export type CronCtx<St = Record<string, CronStepFn>> = CronStepCtx & Extras<CronStepCtx, St>;

/** Same as `s.commit(ops, output)`, for step code outside the context. */
export function commit<O>(ops: unknown[], output: O): Committed<O> {
  return { [COMMIT]: "commit", ops, output } as Committed<O>;
}

/** Same as `s.done(ops, result)`, for step code outside the context. */
export function done<R>(ops: unknown[], result: R): Finished<R> {
  return { [COMMIT]: "done", ops, output: result } as Finished<R>;
}

/**
 * The engine's `schedule.after` knows only entity and args; a target that declares `unique`
 * also needs its unique value (the attribute is required), computed here from the declaration.
 * The op is completed in place: the engine recognizes its own ops by identity.
 */
function withUniqueSchedule<C extends Pick<RunCtx, "schedule">>(ctx: C): C {
  const after: RunCtx["schedule"]["after"] = (when, cmd, args, o) => {
    const op = ctx.schedule.after(when, cmd, args, o) as Extract<EngineOp, { op: "createCommand" }>;
    const decl = cmd as Partial<CommandDecl<any>>;
    if (decl.uniqueAttr && decl.spec) op.data.uniqueValue = uniqueValue(decl as CommandDecl<any>, args);
    return op;
  };
  return { ...ctx, schedule: { ...ctx.schedule, after } };
}

function stepProblems(steps: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const [k, fn] of Object.entries(steps)) {
    if (k.startsWith("$")) problems.push(`steps.${k}: step names starting with "$" are reserved`);
    if (typeof fn !== "function") problems.push(`steps.${k}: must be a function`);
  }
  return problems;
}

export function handler<D extends CommandDecl<any>, St extends Record<string, StepFnFor<D>>>(
  decl: D,
  o: {
    retry?: RetryPreset | Partial<RetryPolicy>;
    /** Commands with the same value of this arg (any command type) run one at a time. */
    queue?: { by: keyof CommandArgs<D> & string };
    steps: St;
    run(ctx: RunCtxFor<D, St>, args: CommandArgs<D>): Promise<CommandResult<D> | CommitResult | void>;
    /** Chunks applied in the failure transaction. */
    onFailure?: (f: FailureInfoFor<D>) => unknown[] | Promise<unknown[]>;
    /** Best-effort effects after the failure is written. */
    afterFailure?: (f: FailureInfoFor<D>) => void | Promise<void>;
  },
): TypedHandlerDef<D> {
  const spec = decl.spec as CommandSpecV2;
  const problems = stepProblems(o.steps ?? {});
  if (o.queue && !Object.hasOwn(spec.args, o.queue.by)) problems.push(`queue.by: "${o.queue.by}" is not an arg`);
  if (typeof o.run !== "function") problems.push("run must be a function");
  let retry: RetryPolicy | undefined;
  try {
    retry = resolveRetry(o.retry);
  } catch (e) {
    problems.push(`retry: ${(e as Error).message}`);
  }
  if (problems.length > 0) throw new CommandDefinitionError(decl.name, problems);
  return {
    command: {
      name: decl.name,
      entity: decl.entity,
      errors: { ...(spec.errors ?? {}) },
      defaultErrorMessage: spec.defaultErrorMessage,
      ...(decl.uniqueAttr ? { uniqueAttr: decl.uniqueAttr } : {}),
      ...(decl.deadlineMs != null ? { deadlineMs: decl.deadlineMs } : {}),
      maxQueueAgeMs: decl.maxQueueAgeMs,
    },
    retry: retry!,
    ...(o.queue ? { queueBy: o.queue.by } : {}),
    steps: { ...o.steps } as unknown as Record<string, StepFn>,
    run: (ctx, args) => (o.run as unknown as HandlerDef["run"])(withUniqueSchedule(ctx), args),
    ...(o.onFailure ? { onFailure: o.onFailure as unknown as HandlerDef["onFailure"] } : {}),
    ...(o.afterFailure ? { afterFailure: o.afterFailure as unknown as HandlerDef["afterFailure"] } : {}),
  };
}

export function cron<St extends Record<string, CronStepFn>>(o: {
  name: string;
  /** Cron pattern (5 or 6 fields, croner syntax). */
  schedule: string;
  /** IANA time zone; defaults to the process time zone. */
  timezone?: string;
  /** Also run once when the worker starts. */
  runOnStart?: boolean;
  retry?: RetryPreset | Partial<RetryPolicy>;
  steps?: St;
  run(ctx: CronCtx<St>): Promise<unknown>;
}): CronDef {
  const name = typeof o.name === "string" && o.name !== "" ? o.name : "(unnamed cron)";
  const problems = stepProblems(o.steps ?? {});
  if (name !== o.name) problems.push("name is required");
  if (typeof o.run !== "function") problems.push("run must be a function");
  try {
    nextRun(o.schedule, o.timezone, Date.now());
  } catch (e) {
    problems.push(`schedule "${o.schedule}"${o.timezone ? ` (timezone "${o.timezone}")` : ""}: ${(e as Error).message}`);
  }
  let retry: RetryPolicy | undefined;
  try {
    retry = resolveRetry(o.retry);
  } catch (e) {
    problems.push(`retry: ${(e as Error).message}`);
  }
  if (problems.length > 0) throw new CommandDefinitionError(name, problems);
  return {
    name: o.name,
    schedule: o.schedule,
    ...(o.timezone !== undefined ? { timezone: o.timezone } : {}),
    ...(o.runOnStart !== undefined ? { runOnStart: o.runOnStart } : {}),
    retry: retry!,
    steps: { ...(o.steps ?? {}) } as unknown as Record<string, StepFn>,
    run: (ctx) => (o.run as unknown as CronDef["run"])(withUniqueSchedule(ctx)),
  };
}
