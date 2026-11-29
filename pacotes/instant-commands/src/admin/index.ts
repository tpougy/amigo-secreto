// instant-commands/admin: the worker side (admin db with handle/cron/startWorker, `handler()`, `cron()`).

/**
 * Register the app schema once (in the worker) to type `Passo<...>`, `s.db` and `Passo<"name">`:
 *
 * ```ts
 * declare module "instant-commands/admin" {
 *   interface Register { schema: typeof schema }
 * }
 * ```
 */
// biome-ignore lint/suspicious/noEmptyInterface: augmented by apps.
export interface Register {}

export { init } from "./init";
export type { AdminWorkerOptions, InstantAdminDatabaseWithWorker, WorkerApi } from "./init";
export { commit, cron, done, handler } from "./handler";
export type {
  AdminDb,
  Committed,
  CronCtx,
  CronStepCtx,
  CronStepFn,
  FailureInfoFor,
  Finished,
  Passo,
  RegisteredSchema,
  RunCtxFor,
  StepCtxFor,
  StepFnFor,
} from "./handler";
export type { CronDef, HandlerDef } from "../engine/handler-def";
export type { RetryPolicy, RetryPreset } from "../engine/retry";
