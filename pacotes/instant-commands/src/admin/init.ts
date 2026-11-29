// `init` for the worker: the admin SDK client plus `handle`, `cron`, `startWorker` and `stopWorker`.
import { init as adminInit, type InstantAdminDatabase, type InstantConfig, type InstantSchemaDef } from "@instantdb/admin";
import type { CommandDecl } from "../define/types";
import { errorClass } from "../engine/discovery";
import type { CronDef, HandlerDef } from "../engine/handler-def";
import { HISTORY_CRON_NAME, historyCleanupCron, type HistoryOptions } from "../engine/history-cleanup";
import { CommandDefinitionError } from "../errors";
import { InstantStore } from "../engine/instant-store";
import { Scheduler, type WorkerOptions } from "../engine/scheduler";
import type { Store } from "../engine/store";

export type SchemaWithCommands = InstantSchemaDef<any, any, any> & { commands: Record<string, CommandDecl<any>> };

export type AdminWorkerOptions = WorkerOptions & {
  /**
   * The built-in `ic-history-cleanup` cron (old `icSteps` and finished `icRuns`; never commands).
   * Options override the defaults (30 days, `"0 5 * * *"`, the process time zone like `cron()`);
   * `false` does not register it.
   */
  history?: false | HistoryOptions;
  /** SIGTERM/SIGINT → `stopWorker()`, then exit 0 (even if stopping fails). Default true. */
  handleSignals?: boolean;
  /** Called after a signal-triggered stop. Default `process.exit`. */
  exit?: (code: number) => void;
  /** @internal Tests: replace or wrap the store the engine uses. */
  wrapStore?: (store: Store) => Store;
};

export type WorkerApi = {
  /** Registers the handler of a command of the schema (one per command). */
  handle(def: HandlerDef): void;
  /** Registers a cron (names are unique). */
  cron(def: CronDef): void;
  /** Starts the worker; throws if a command of the schema has no handler. Resolves once it holds the worker lock. */
  startWorker(o?: AdminWorkerOptions): Promise<void>;
  /** Stops taking work, waits for running commands (up to `drainMs`), releases the lock. */
  stopWorker(): Promise<void>;
};

export type InstantAdminDatabaseWithWorker<S extends SchemaWithCommands, UseDates extends boolean> = InstantAdminDatabase<
  S,
  UseDates,
  InstantConfig<S, UseDates>
> &
  WorkerApi;

const SIGNALS = ["SIGTERM", "SIGINT"] as const;

/** One-line JSON; callers pass only ids, counts, codes and class names. */
function defaultLog(ev: string, f: Record<string, unknown>): void {
  const line = JSON.stringify({ t: new Date().toISOString(), ev, ...f });
  if (/error|failed|lost/.test(ev)) console.error(line);
  else console.log(line);
}

/** `init` of `@instantdb/admin` (same arguments) with the worker methods added. */
export function init<S extends SchemaWithCommands, UseDates extends boolean = false>(
  config: Omit<InstantConfig<S, UseDates>, "useDateObjects" | "schema"> & { schema: S; useDateObjects?: UseDates },
): InstantAdminDatabaseWithWorker<S, UseDates> {
  const db = adminInit<S, UseDates>(config);
  const decls = Object.values(config.schema.commands) as CommandDecl<any>[];
  const handlers = new Map<string, HandlerDef>();
  const crons = new Map<string, CronDef>();
  let scheduler: Scheduler | undefined;
  let onSignal: ((sig: NodeJS.Signals) => void) | undefined;

  const removeSignals = () => {
    if (!onSignal) return;
    for (const s of SIGNALS) process.off(s, onSignal);
    onSignal = undefined;
  };

  const api: WorkerApi = {
    handle(def) {
      const decl = decls.find((d) => d.entity === def.command.entity);
      if (!decl) throw new Error(`instant-commands: command "${def.command.name}" is not in the schema`);
      if (handlers.has(decl.entity)) throw new Error(`instant-commands: command "${decl.name}" already has a handler`);
      handlers.set(decl.entity, def);
    },

    cron(def) {
      if (crons.has(def.name)) throw new Error(`instant-commands: cron "${def.name}" is already registered`);
      crons.set(def.name, def);
    },

    async startWorker(o = {}) {
      if (scheduler) throw new Error("instant-commands: worker already started");
      const missing = decls.filter((d) => !handlers.has(d.entity)).map((d) => d.name);
      if (missing.length) throw new Error(`instant-commands: no handler for command(s): ${missing.join(", ")}`);

      const { handleSignals = true, exit = (code: number) => process.exit(code), wrapStore, history, ...opts } = o;
      // Validated before anything starts, like `cron()`.
      const builtIn: CronDef[] = [];
      if (history !== false) {
        const def = historyCleanupCron(history ?? {});
        if (crons.has(def.name)) {
          throw new CommandDefinitionError(HISTORY_CRON_NAME, [
            `a cron named "${HISTORY_CRON_NAME}" is already registered; remove it or pass history: false`,
          ]);
        }
        builtIn.push(def);
      }
      const log = opts.log ?? defaultLog;
      const uniqueAttrs: Record<string, string | undefined> = {};
      for (const d of decls) uniqueAttrs[d.entity] = d.uniqueAttr ?? undefined;
      const base = new InstantStore(db as InstantAdminDatabase<any>, { entities: decls.map((d) => d.entity), uniqueAttrs, log });
      const store = wrapStore ? wrapStore(base) : base;
      const defs = new Map<string, HandlerDef>();
      for (const def of handlers.values()) defs.set(def.command.name, def);
      const s = new Scheduler({
        store,
        defs,
        crons: [...crons.values(), ...builtIn],
        db,
        // Replay twice (determinism check) unless NODE_ENV is "production": production deployments
        // MUST set NODE_ENV=production, or every command's `run` is replayed a second time.
        opts: { ...opts, log, devReplayTwice: opts.devReplayTwice ?? process.env.NODE_ENV !== "production" },
      });
      scheduler = s;

      if (handleSignals) {
        let handled = false;
        onSignal = (sig) => {
          if (handled) return;
          handled = true;
          log("ic.worker.signal", { signal: sig });
          void (async () => {
            try {
              // Through the object, so a wrapped stopWorker is honored.
              await (db as unknown as WorkerApi).stopWorker();
            } catch (e) {
              log("ic.worker.stop_error", { errorClass: errorClass(e) });
            } finally {
              exit(0);
            }
          })();
        };
        for (const sig of SIGNALS) process.on(sig, onSignal);
      }

      try {
        await s.start();
      } catch (e) {
        removeSignals();
        if (scheduler === s) scheduler = undefined;
        throw e;
      }
    },

    async stopWorker() {
      removeSignals();
      const s = scheduler;
      if (!s) return;
      try {
        await s.stop();
      } finally {
        if (scheduler === s) scheduler = undefined;
      }
    },
  };

  for (const key of Object.keys(api) as (keyof WorkerApi)[]) {
    if (key in db) throw new Error(`instant-commands: "${key}" already exists on the admin db`);
  }
  return Object.assign(db, api) as InstantAdminDatabaseWithWorker<S, UseDates>;
}
