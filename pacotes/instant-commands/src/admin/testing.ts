// instant-commands/testing: helpers to test handlers.
// - `runCommand`: one command through the real engine against an in-memory store (no server, no waiting).
// - `testCommand`: the full path against a real Instant app: the user's send goes through the rules, the
//   engine runs the handler, and the view is read back as that user.
import { id as newId, tx, type InstantAdminDatabase } from "@instantdb/admin";
import type { CommandArgs, CommandDecl } from "../define/types";
import { execute, type Outcome } from "../engine/executor";
import type { HandlerDef, TypedHandlerDef } from "../engine/handler-def";
import { InstantStore } from "../engine/instant-store";
import { MemoryStore, type Fault } from "../engine/memory-store";
import type { Store } from "../engine/store";
import { commandCreate, rejectionCode, rejectionMessage, viewOf, type CommandView } from "../front/store";
import type { SchemaWithCommands } from "./init";

export type { Fault } from "../engine/memory-store";
export { MemoryStore } from "../engine/memory-store";
export type { Outcome } from "../engine/executor";

/** Args of the declaration a handler was built from (any record for an untyped `HandlerDef`). */
export type ArgsOf<D> = unknown extends D ? Record<string, unknown> : CommandArgs<D>;

type Log = (ev: string, f: Record<string, unknown>) => void;

const TERMINAL = new Set(["done", "failed", "cancelled", "gone"]);
/** Safety net against a handler that never ends (each retry or sleep is one iteration). */
const MAX_EXECUTIONS = 10_000;

/**
 * Seeds a `pending` command with `args` and runs it through the engine until it ends. Retries and sleeps
 * advance a virtual clock instead of waiting. The engine replays each run a second time (determinism
 * check) unless `devReplayTwice: false`. `queue`/`locks` play no part (one command).
 */
export async function runCommand<D = unknown>(
  def: TypedHandlerDef<D>,
  args: ArgsOf<D>,
  o: {
    store?: MemoryStore;
    /** What the steps receive as `s.db` (default `{}`). */
    db?: unknown;
    faults?: Fault[];
    /** Id of the seeded command (default: random). */
    id?: string;
    devReplayTwice?: boolean;
    log?: Log;
  } = {},
): Promise<{ outcome: Outcome; store: MemoryStore }> {
  let offset = 0;
  const now = () => Date.now() + offset;
  const store =
    o.store ?? new MemoryStore({ now, uniqueAttrs: def.command.uniqueAttr ? { [def.command.entity]: def.command.uniqueAttr } : {} });
  for (const f of o.faults ?? []) store.inject(f);
  const id = o.id ?? newId();
  const entity = def.command.entity;
  store.seedCommand({ id, entity, status: "pending", createdAt: now(), attempts: 0, args: { ...(args as object) } });

  const outcome = await drive({
    store,
    def,
    entity,
    id,
    db: o.db ?? {},
    now,
    log: o.log ?? (() => {}),
    devReplayTwice: o.devReplayTwice ?? true,
    wait: async (ms) => {
      offset += ms;
    },
  });
  return { outcome, store };
}

/** Executes the command until a terminal outcome, waiting (through `wait`) for each retry or sleep. */
async function drive(o: {
  store: Store;
  def: HandlerDef;
  entity: string;
  id: string;
  db: unknown;
  now: () => number;
  log: Log;
  devReplayTwice: boolean;
  wait: (ms: number) => Promise<void>;
  /** Stop waiting after this instant (real time); the last outcome is returned. */
  until?: number;
}): Promise<Outcome> {
  for (let n = 0; n < MAX_EXECUTIONS; n++) {
    const row = await o.store.loadCommand(o.entity, o.id);
    if (!row) return { kind: "gone" };
    const outcome = await execute({
      store: o.store,
      def: o.def,
      row,
      db: o.db,
      now: o.now,
      log: o.log,
      devReplayTwice: o.devReplayTwice,
    });
    if (TERMINAL.has(outcome.kind)) return outcome;
    const at = outcome.kind === "retry" ? outcome.at : outcome.kind === "sleep" ? outcome.until : o.now();
    if (o.until !== undefined && at > o.until) return outcome;
    await o.wait(Math.max(0, at - o.now()));
  }
  throw new Error(`instant-commands: command ${o.entity}:${o.id} did not end after ${MAX_EXECUTIONS} executions`);
}

type CommandsOf<S> = S extends { commands: infer C } ? C : never;

export type TestCommand<S extends SchemaWithCommands> = {
  /** Acts as `user`: `user.db` is a client acting as them, e.g. `adminDb.asUser({ email })`. */
  as(user: { db: unknown }): {
    /**
     * Sends the command as the user (rules apply), runs it with its handler until it ends, and resolves
     * with the view the user would see. A refused send resolves with `rejected` set and nothing runs.
     */
    send<N extends keyof CommandsOf<S> & string>(name: N, args: CommandArgs<CommandsOf<S>[N]>): Promise<CommandView<CommandsOf<S>[N]>>;
  };
};

/**
 * The full path against a real Instant app (use a test app). It runs the engine in-process for the sent
 * command only: no worker lock, no `queue`, no other commands; retries and sleeps wait in real time, up to
 * `timeoutMs` (default 60 s). Do not run it while a worker of the same app is up.
 */
export function testCommand<S extends SchemaWithCommands>(
  schema: S,
  handlers: HandlerDef[],
  db: InstantAdminDatabase<S, any, any>,
  o: { timeoutMs?: number; log?: Log; devReplayTwice?: boolean } = {},
): TestCommand<S> {
  const decls = Object.values(schema.commands) as CommandDecl<any>[];
  const uniqueAttrs: Record<string, string | undefined> = {};
  for (const d of decls) uniqueAttrs[d.entity] = d.uniqueAttr ?? undefined;
  const log = o.log ?? (() => {});

  return {
    as(user) {
      const userDb = user.db as {
        transact(chunks: unknown): Promise<unknown>;
        query(q: unknown): Promise<Record<string, Record<string, any>[] | undefined>>;
      };
      return {
        async send(name, args) {
          const decl = (schema.commands as Record<string, CommandDecl<any>>)[name];
          if (!decl) throw new Error(`instant-commands: command "${name}" is not in the schema`);
          const def = handlers.find((h) => h.command.entity === decl.entity);
          if (!def) throw new Error(`instant-commands: no handler for command "${name}"`);
          type V = CommandView<CommandsOf<S>[typeof name]>;
          const rejected = (code: Parameters<typeof rejectionMessage>[1]) =>
            viewOf(decl, null, { sending: false, rejected: { code, message: rejectionMessage(decl, code) }, id: null }) as V;

          const built = commandCreate(decl, (args ?? {}) as Record<string, unknown>);
          if (!built) return rejected("invalid");
          const id = newId();
          const chunk = (tx as any)[decl.entity][id].create(built.data);
          try {
            await userDb.transact(Object.keys(built.links).length > 0 ? chunk.link(built.links) : chunk);
          } catch (e) {
            return rejected(rejectionCode(e));
          }

          const store = new InstantStore(db as InstantAdminDatabase<any>, { entities: decls.map((d) => d.entity), uniqueAttrs, log });
          await drive({
            store,
            def,
            entity: decl.entity,
            id,
            db,
            now: Date.now,
            log,
            devReplayTwice: o.devReplayTwice ?? true,
            wait: (ms) => new Promise((r) => setTimeout(r, ms)),
            until: Date.now() + (o.timeoutMs ?? 60_000),
          });

          const res = await userDb.query({ [decl.entity]: { $: { where: { id } } } });
          const row = (res[decl.entity]?.[0] ?? null) as (Record<string, any> & { id: string }) | null;
          return viewOf(decl, row, { sending: false, rejected: null, id }) as V;
        },
      };
    },
  };
}
