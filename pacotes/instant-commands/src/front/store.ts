// Framework-independent command store for the browser: sends a command (one `create` of its row) and
// follows its state. Browser-safe: only @instantdb/core and the declaration layer.
import { id, tx, type InstantCoreDatabase, type InstantSchemaDef } from "@instantdb/core";
import type { Command } from "../command";
import { linksOf } from "../define/command";
import {
  isAttr,
  LinkArg,
  type CommandArgs,
  type CommandDecl,
  type CommandErrorCode,
  type CommandResult,
  type CommandSpecV2,
  type CommandStatusV2,
  type RejectedCode,
} from "../define/types";
import { uniqueValue } from "../define/unique";
import { validateInput } from "../fields";

export type Rejection = { code: RejectedCode; message: string };

export type CommandView<D> = {
  /** Id of the command shown: the last one sent (confirmed by the server), or the newest of `latest`. */
  id: string | null;
  /** True from `send` until the server confirms or refuses the row. */
  sending: boolean;
  /** Why the last `send` was refused before any row existed; cleared by the next `send`. */
  rejected: Rejection | null;
  status: CommandStatusV2 | null;
  phase: string | null;
  result: CommandResult<D> | null;
  error: { code: CommandErrorCode<D>; message: string } | null;
  /** `pending` or `running`. */
  open: boolean;
  running: boolean;
  done: boolean;
  failed: boolean;
  /** `!open && !sending`. */
  canSend: boolean;
};

export type CommandStoreOptions<D> = {
  /**
   * Follow the newest command (by `createdAt`) whose args match these values, instead of the last one sent.
   * Link args match by target id.
   */
  latest?: Partial<CommandArgs<D>>;
  /** `"reject"` (default): refuse with `offline` when not connected. `"queue"`: let the SDK queue the row. */
  offline?: "reject" | "queue";
};

export type CommandStore<D> = {
  /** Validates and sends. Never throws: refusals land in `rejected`. */
  send(args: CommandArgs<D>): Promise<void>;
  /** Calls `cb` now and on every change. Returns the unsubscribe function. */
  subscribe(cb: (v: CommandView<D>) => void): () => void;
  /** Closes the query subscription and drops every listener. */
  destroy(): void;
};

/**
 * What the store needs from `InstantCoreDatabase`. The connection status is read from `_reactor.status`
 * (the same value `subscribeConnectionStatus` reports; 1.0.67 has no public getter): only `authenticated`
 * counts as online.
 */
export type CoreLike = Pick<InstantCoreDatabase<any, any>, "transact" | "subscribeQuery">;

const DEFAULT_REJECTED: Record<RejectedCode, string> = {
  duplicate: "A request like this already exists.",
  rateLimited: "Too many requests. Try again later.",
  denied: "You are not allowed to do this.",
  offline: "You are offline. Try again when you are back online.",
  invalid: "Invalid input.",
};

/** Instant error body types and the rejection they become. */
const REJECTION_BY_TYPE: Record<string, RejectedCode> = {
  "record-not-unique": "duplicate",
  "rate-limited": "rateLimited",
  "permission-denied": "denied",
  "permission-evaluation-failed": "denied",
  "validation-failed": "invalid",
  "param-missing": "invalid",
  "param-malformed": "invalid",
};

/**
 * Rejection code of a failed `transact`.
 * - An `InstantAPIError` (REST/admin path) carries `body.type`: mapped by `REJECTION_BY_TYPE`.
 * - Over the websocket, core 1.0.67 drops `type` and rejects with an `InstantError` holding only `message`,
 *   `hint` and `traceId`, so the hint is read: `retry-after` (rate limit), `expected: "perms-pass?"`
 *   (permission), a `triple` record with a unique-attribute message (duplicate).
 * - The SDK's local schema check throws `TransactionValidationError`: `invalid`.
 * - Any other server refusal (it has a `traceId`) counts as `denied`. An error that never reached the server
 *   (timeout, socket) is `offline`.
 */
export function rejectionCode(e: unknown): RejectedCode {
  const err = (e ?? {}) as { name?: unknown; message?: unknown; body?: { type?: unknown }; hint?: any; traceId?: unknown };
  const type = err.body?.type;
  if (typeof type === "string") return REJECTION_BY_TYPE[type] ?? "denied";
  if (err.name === "TransactionValidationError") return "invalid";
  const hint = err.hint;
  if (hint && typeof hint === "object") {
    if ("retry-after" in hint) return "rateLimited";
    if (hint.expected === "perms-pass?") return "denied";
    if (hint["record-type"] === "triple" && /unique/i.test(String(err.message))) return "duplicate";
  }
  return err.traceId ? "denied" : "offline";
}

function connectionStatus(core: CoreLike): string | undefined {
  return (core as { _reactor?: { status?: string } })._reactor?.status;
}

/** The v1 shape `validateInput` reads: data args as fields, link args as links. */
function inputShape(spec: CommandSpecV2): Command {
  const fields: Record<string, any> = {};
  for (const [k, a] of Object.entries(spec.args)) if (isAttr(a)) fields[k] = a;
  return { fields, links: linksOf(spec) } as unknown as Command;
}

type Row = Record<string, any> & { id: string };

export function createCommandStore<D extends CommandDecl<any>>(
  o: { core: CoreLike; decl: D } & CommandStoreOptions<D>,
): CommandStore<D> {
  const { core, decl } = o;
  const spec = decl.spec as CommandSpecV2;
  const shape = inputShape(spec);
  const listeners = new Set<(v: CommandView<D>) => void>();

  let row: Row | null = null; // what the subscription last delivered
  let shown: Row | null = null; // what the view shows (frozen while sending)
  let inflight = 0;
  let rejected: Rejection | null = null;
  let sentId: string | null = null; // without `latest`: the last confirmed send
  let unsubQuery: (() => void) | null = null;
  let destroyed = false;

  const message = (code: RejectedCode): string => spec.rejected?.[code] ?? DEFAULT_REJECTED[code];

  function errorOf(r: Row | null): CommandView<D>["error"] {
    if (!r || (r.status !== "failed" && r.status !== "cancelled")) return null;
    const code = (r.errorCode ?? "UNEXPECTED") as string;
    return {
      code: code as CommandErrorCode<D>,
      message: r.error ?? spec.errors?.[code] ?? spec.defaultErrorMessage,
    };
  }

  function view(): CommandView<D> {
    const r = shown;
    const status = (r?.status ?? null) as CommandStatusV2 | null;
    const open = status === "pending" || status === "running";
    const sending = inflight > 0;
    return {
      id: r?.id ?? (o.latest ? null : sentId),
      sending,
      rejected,
      status,
      phase: r?.phase ?? null,
      result: (r?.result ?? null) as CommandResult<D> | null,
      error: errorOf(r),
      open,
      running: status === "running",
      done: status === "done",
      failed: status === "failed",
      canSend: !open && !sending,
    };
  }

  function emit() {
    if (destroyed) return;
    const v = view();
    for (const cb of listeners) {
      try {
        cb(v);
      } catch (e) {
        console.error("instant-commands: command store listener failed", e);
      }
    }
  }

  function follow(q: Record<string, unknown>) {
    unsubQuery?.();
    unsubQuery = core.subscribeQuery(q as any, (res: any) => {
      // Errors keep the last state; core reports them as `{ error }`.
      if (res == null || res.error || !res.data) return;
      row = (res.data[spec.entity]?.[0] as Row | undefined) ?? null;
      if (inflight === 0) shown = row;
      emit();
    }) as () => void;
  }

  // `latest` with a missing value (e.g. an id still loading) follows nothing rather than the whole entity.
  const latest = o.latest ? Object.entries(o.latest) : null;
  if (latest && latest.length > 0 && latest.every(([, v]) => v !== undefined && v !== null)) {
    const where: Record<string, unknown> = {};
    for (const [k, v] of latest) where[spec.args[k] instanceof LinkArg ? `${k}.id` : k] = v;
    follow({ [spec.entity]: { $: { where, order: { createdAt: "desc" }, limit: 1 } } });
  }

  function reject(code: RejectedCode) {
    rejected = { code, message: message(code) };
    emit();
  }

  async function send(args: CommandArgs<D>): Promise<void> {
    rejected = null;
    const values = (args ?? {}) as Record<string, unknown>;
    if (validateInput(shape, values, "client").length > 0) return reject("invalid");

    const data: Record<string, unknown> = { status: "pending", attempts: 0, createdAt: Date.now() };
    const links: Record<string, string> = {};
    for (const [k, a] of Object.entries(spec.args)) {
      if (a instanceof LinkArg) links[k] = values[k] as string;
      else if (values[k] !== undefined) data[k] = values[k];
    }
    if (decl.uniqueAttr) {
      try {
        data[decl.uniqueAttr] = uniqueValue(decl, values);
      } catch {
        return reject("invalid");
      }
    }

    if ((o.offline ?? "reject") === "reject" && connectionStatus(core) !== "authenticated") return reject("offline");

    const rowId = id();
    if (inflight++ === 0) shown = row;
    let refused: RejectedCode | null = null;
    try {
      emit();
      const chunk = (tx as any)[spec.entity][rowId].create(data);
      await core.transact(Object.keys(links).length > 0 ? chunk.link(links) : chunk);
    } catch (e) {
      refused = rejectionCode(e);
    } finally {
      inflight--;
    }
    if (refused) rejected = { code: refused, message: message(refused) };
    else if (!o.latest && !destroyed) {
      sentId = rowId;
      // Until the subscription delivers it, show the row as written (the server accepted it).
      row = { ...data, id: rowId };
      follow({ [spec.entity]: { $: { where: { id: rowId } } } });
    }
    if (inflight === 0) shown = row;
    emit();
  }

  return {
    send: (args) => send(args).catch((e) => console.error("instant-commands: unexpected send failure", e)),
    subscribe(cb) {
      listeners.add(cb);
      if (!destroyed) cb(view());
      return () => listeners.delete(cb);
    },
    destroy() {
      destroyed = true;
      unsubQuery?.();
      unsubQuery = null;
      listeners.clear();
    },
  };
}

/** An Instant schema made by `schema()`: it carries the declared commands. */
export type SchemaWithCommandDecls = InstantSchemaDef<any, any, any> & { commands: Record<string, CommandDecl<any>> };

/** Command names of a schema made by `schema()`. */
export type CommandNameOf<S extends SchemaWithCommandDecls> = keyof S["commands"] & string;

/** The declaration of a command, looked up by name; throws on an unknown name (a programming error). */
export function declOf<S extends SchemaWithCommandDecls, N extends CommandNameOf<S>>(schema: S, name: N): S["commands"][N] {
  const decl = schema.commands?.[name];
  if (!decl) throw new Error(`instant-commands: unknown command "${name}"`);
  return decl as S["commands"][N];
}

const ours = new WeakSet<object>();

/**
 * Adds `key: value` to `db`; throws if `db` already has `key`, so an SDK member is never replaced. A member
 * added by a previous `extend` is replaced (the core caches one client per app, so `init` may see it again).
 */
export function extend<T extends object, K extends string, V extends object>(db: T, key: K, value: V): T & { [P in K]: V } {
  const current = (db as Record<string, unknown>)[key];
  if (key in db && !(typeof current === "function" && ours.has(current))) {
    throw new Error(`instant-commands: "${key}" already exists on db`);
  }
  ours.add(value);
  return Object.assign(db, { [key]: value } as { [P in K]: V });
}
