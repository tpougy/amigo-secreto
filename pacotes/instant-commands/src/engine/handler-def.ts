// Internal handler shape: produced by the admin layer (Task 11), consumed by the executor.
import type { RetryPolicy } from "./retry";
import type { CommandRow } from "./store";

/** Brand marking the value returned by `s.commit(...)` / `s.done(...)`. */
export const COMMIT: unique symbol = Symbol("instant-commands.commit");

export type StepFn = (s: StepCtx, ...args: any[]) => unknown | Promise<unknown>;
export type CommitResult = { [COMMIT]: "commit" | "done"; ops: unknown[]; output: unknown };

export type HandlerDef = {
  command: {
    name: string;
    entity: string;
    errors: Record<string, string>;
    /** Message written on the row for codes without an entry in `errors`. */
    defaultErrorMessage: string;
    /** Message written for EXPIRED; undefined = `DEFAULT_EXPIRED_MESSAGE` (R14). */
    expiredMessage?: string;
    uniqueAttr?: string;
    deadlineMs?: number;
    /** Max wait between request (`runAt ?? createdAt`) and start; undefined = 1 h, null = no limit. */
    maxQueueAgeMs?: number | null;
  };
  retry: RetryPolicy;
  queueBy?: string;
  steps: Record<string, StepFn>;
  run: (ctx: RunCtx, args: Record<string, unknown>) => Promise<unknown>;
  onFailure?: (f: FailureInfo) => unknown[] | Promise<unknown[]>;
  afterFailure?: (f: FailureInfo) => void | Promise<void>;
};

/** Type-only key: carries the command declaration a `HandlerDef` was built from (no runtime value). */
export declare const HANDLER_DECL: unique symbol;
/** A `HandlerDef` that remembers its declaration `D` (what `handler(decl, ...)` returns). */
export type TypedHandlerDef<D> = HandlerDef & { readonly [HANDLER_DECL]?: D };

export type StepCtx = {
  db: unknown;
  command: CommandRow;
  done(ops: unknown[], result: unknown): CommitResult;
  commit(ops: unknown[], output: unknown): CommitResult;
  fail(code: string): never;
  progress(phase: string): void;
};

export type RunCtx = StepCtx & {
  steps: Record<string, (...a: any[]) => Promise<any>>;
  step(name: string, fn: StepFn, ...args: any[]): Promise<any>;
  sleep(d: string | number): Promise<void>;
  schedule: {
    after(
      when: string | number | Date,
      cmd: { entity: string; name: string },
      args: Record<string, unknown>,
      o: { key: string },
    ): unknown;
    cancel(cmd: { entity: string }, o: { key: string }): unknown;
  };
};

export type FailureInfo = { command: CommandRow; code: string; db: unknown };

export type CronDef = {
  name: string;
  schedule: string;
  timezone?: string;
  runOnStart?: boolean;
  retry: RetryPolicy;
  steps: Record<string, StepFn>;
  run: (ctx: Omit<RunCtx, "command" | "done" | "fail">) => Promise<unknown>;
};

export function isCommitResult(x: unknown): x is CommitResult {
  return typeof x === "object" && x !== null && COMMIT in x;
}
