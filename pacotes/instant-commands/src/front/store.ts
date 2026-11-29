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
  DEFAULT_CANCELLED_MESSAGE,
  DEFAULT_EXPIRED_MESSAGE,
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
   * Link args match by target id. `null` selects this mode with no scope yet (follows nothing until
   * `setLatest`); a missing value in the scope also follows nothing.
   */
  latest?: Partial<CommandArgs<D>> | null;
  /** `"reject"` (default): refuse with `offline` when not connected. `"queue"`: let the SDK queue the row. */
  offline?: "reject" | "queue";
};

export type CommandStore<D> = {
  /** Validates and sends. Never throws: refusals land in `rejected`. */
  send(args: CommandArgs<D>): Promise<void>;
  /** Calls `cb` now and on every change. Returns the unsubscribe function. */
  subscribe(cb: (v: CommandView<D>) => void): () => void;
  /** The current view. */
  current(): CommandView<D>;
  /**
   * Re-targets `latest` (switching to that mode if needed): resubscribes and resets the view when the scope
   * changed; a no-op when it did not.
   */
  setLatest(scope: Partial<CommandArgs<D>> | null | undefined): void;
  /** Closes the query subscriptions and drops every listener. */
  destroy(): void;
};

/**
 * What the store needs from `InstantCoreDatabase`. The connection status is read from `_reactor.status`, an
 * internal field of core 1.0.67 (the same value `subscribeConnectionStatus` reports, which has no public
 * getter); only `authenticated` counts as online. Pinned by a test on a real core client (store.test.ts).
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

/** Any other server refusal: not a known permission/unique/rate-limit shape, so the request itself was bad. */
const OTHER_SERVER_REJECTION: RejectedCode = "invalid";

/**
 * Rejection code of a failed `transact`.
 * - An `InstantAPIError` (REST/admin path) carries `body.type`: mapped by `REJECTION_BY_TYPE`.
 * - Over the websocket, core 1.0.67 drops `type` and rejects with an `InstantError` holding only `message`,
 *   `hint` and `traceId`, so the hint is read: `retry-after` (rate limit), `expected: "perms-pass?"`
 *   (permission), a `triple` record with a unique-attribute message (duplicate).
 * - The SDK's local schema check throws `TransactionValidationError`: `invalid`.
 * - Any other server refusal (unknown `body.type`, or a `traceId`) is `OTHER_SERVER_REJECTION` (`invalid`):
 *   only known permission shapes are `denied`. An error that never reached the server (timeout, socket) is
 *   `offline`; the store then keeps watching for the row (see `send`).
 */
export function rejectionCode(e: unknown): RejectedCode {
  const err = (e ?? {}) as { name?: unknown; message?: unknown; body?: { type?: unknown }; hint?: any; traceId?: unknown };
  const type = err.body?.type;
  if (typeof type === "string") return REJECTION_BY_TYPE[type] ?? OTHER_SERVER_REJECTION;
  if (err.name === "TransactionValidationError") return "invalid";
  const hint = err.hint;
  if (hint && typeof hint === "object") {
    if ("retry-after" in hint) return "rateLimited";
    if (hint.expected === "perms-pass?") return "denied";
    if (hint["record-type"] === "triple" && /unique/i.test(String(err.message))) return "duplicate";
  }
  if (/^permission denied/i.test(String(err.message))) return "denied";
  return err.traceId ? OTHER_SERVER_REJECTION : "offline";
}

export function connectionStatus(core: CoreLike): string | undefined {
  return (core as { _reactor?: { status?: string } })._reactor?.status;
}

/** The flat rule shape `validateInput` reads: data args as fields, link args as links. */
function inputShape(spec: CommandSpecV2): Command {
  const fields: Record<string, any> = {};
  for (const [k, a] of Object.entries(spec.args)) if (isAttr(a)) fields[k] = a;
  return { fields, links: linksOf(spec) } as unknown as Command;
}

type Row = Record<string, any> & { id: string };

/**
 * The row a send creates (`data`) and its links, from the args: validates the input and computes the
 * `unique` value. `null` when the input is invalid.
 */
export function commandCreate(
  decl: CommandDecl<any>,
  values: Record<string, unknown>,
  now = Date.now(),
): { data: Record<string, unknown>; links: Record<string, string> } | null {
  const spec = decl.spec as CommandSpecV2;
  if (validateInput(inputShape(spec), values, "client").length > 0) return null;
  const data: Record<string, unknown> = { status: "pending", attempts: 0, createdAt: now };
  const links: Record<string, string> = {};
  for (const [k, a] of Object.entries(spec.args)) {
    if (a instanceof LinkArg) links[k] = values[k] as string;
    else if (values[k] !== undefined) data[k] = values[k];
  }
  if (decl.uniqueAttr) {
    try {
      data[decl.uniqueAttr] = uniqueValue(decl, values);
    } catch {
      return null;
    }
  }
  return { data, links };
}

/** The message of a rejection: the declaration's `rejected` entry, or the default text. */
export function rejectionMessage(decl: CommandDecl<any>, code: RejectedCode): string {
  return (decl.spec as CommandSpecV2).rejected?.[code] ?? DEFAULT_REJECTED[code];
}

/** The view of a command row (`null`: no row) plus the send state. */
export function viewOf<D extends CommandDecl<any>>(
  decl: D,
  r: Row | null,
  o: { sending: boolean; rejected: Rejection | null; id: string | null },
): CommandView<D> {
  const spec = decl.spec as CommandSpecV2;
  const status = (r?.status ?? null) as CommandStatusV2 | null;
  const open = status === "pending" || status === "running";
  let error: CommandView<D>["error"] = null;
  if (r && status === "cancelled") {
    error = { code: "CANCELLED" as CommandErrorCode<D>, message: DEFAULT_CANCELLED_MESSAGE };
  } else if (r && status === "failed") {
    const code = (r.errorCode ?? "UNEXPECTED") as string;
    // EXPIRED has its own message (R14), also for rows written with the old default.
    const message =
      code === "EXPIRED"
        ? (spec.expiredMessage ?? DEFAULT_EXPIRED_MESSAGE)
        : (r.error ?? spec.errors?.[code] ?? spec.defaultErrorMessage);
    error = { code: code as CommandErrorCode<D>, message };
  }
  return {
    id: r?.id ?? o.id,
    sending: o.sending,
    rejected: o.rejected,
    status,
    phase: r?.phase ?? null,
    result: (r?.result ?? null) as CommandResult<D> | null,
    error,
    open,
    running: status === "running",
    done: status === "done",
    failed: status === "failed",
    canSend: !open && !o.sending,
  };
}

export function createCommandStore<D extends CommandDecl<any>>(
  o: { core: CoreLike; decl: D } & CommandStoreOptions<D>,
): CommandStore<D> {
  const { core, decl } = o;
  const spec = decl.spec as CommandSpecV2;
  const listeners = new Set<(v: CommandView<D>) => void>();

  let latestMode = o.latest !== undefined;
  let scopeKey: string | null = null; // JSON of the `latest` query followed, or null for none
  let row: Row | null = null; // what the subscription last delivered
  let shown: Row | null = null; // what the view shows (frozen while sending)
  let inflight = 0;
  let rejected: Rejection | null = null;
  let sentId: string | null = null; // without `latest`: the last confirmed send
  let unsubQuery: (() => void) | null = null;
  let unsubProbe: (() => void) | null = null; // watches a row whose send was reported `offline`
  let destroyed = false;

  const message = (code: RejectedCode): string => rejectionMessage(decl, code);

  function view(): CommandView<D> {
    return viewOf(decl, shown, { sending: inflight > 0, rejected, id: latestMode ? null : sentId });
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

  const byId = (rowId: string) => ({ [spec.entity]: { $: { where: { id: rowId } } } });

  /** Subscribes `q`; `onRow` gets the first row of each successful result (errors keep the last state). */
  function watch(q: Record<string, unknown>, onRow: (r: Row | null) => void): () => void {
    return core.subscribeQuery(q as any, (res: any) => {
      if (res == null || res.error || !res.data) return;
      onRow((res.data[spec.entity]?.[0] as Row | undefined) ?? null);
    }) as () => void;
  }

  function follow(q: Record<string, unknown> | null) {
    unsubQuery?.();
    unsubQuery = null;
    if (!q) return;
    unsubQuery = watch(q, (r) => {
      row = r;
      if (inflight === 0) shown = row;
      emit();
    });
  }

  function closeProbe() {
    unsubProbe?.();
    unsubProbe = null;
  }

  /** After an `offline` outcome the row may still land (timeout, queued): if it shows up, adopt it. */
  function probe(rowId: string) {
    closeProbe();
    unsubProbe = watch(byId(rowId), (r) => {
      if (r?.id !== rowId || destroyed) return;
      closeProbe();
      rejected = null;
      if (latestMode) emit(); // the `latest` query shows it
      else {
        sentId = rowId;
        row = r;
        if (inflight === 0) shown = row;
        follow(byId(rowId));
        emit();
      }
    });
  }

  function setLatest(scope: Partial<CommandArgs<D>> | null | undefined) {
    if (destroyed) return;
    latestMode = true;
    const entries = scope ? Object.entries(scope) : [];
    let q: Record<string, unknown> | null = null;
    if (entries.length > 0 && entries.every(([, v]) => v !== undefined && v !== null)) {
      const where: Record<string, unknown> = {};
      for (const [k, v] of entries) where[spec.args[k] instanceof LinkArg ? `${k}.id` : k] = v;
      q = { [spec.entity]: { $: { where, order: { createdAt: "desc" }, limit: 1 } } };
    }
    const key = q ? JSON.stringify(q) : null;
    if (key === scopeKey && (unsubQuery !== null || key === null)) return;
    scopeKey = key;
    // A new scope: nothing of the old one is shown.
    row = null;
    shown = null;
    follow(q);
    emit();
  }

  // `latest` with a missing value (e.g. an id still loading) follows nothing rather than the whole entity.
  if (o.latest) setLatest(o.latest);

  function reject(code: RejectedCode) {
    rejected = { code, message: message(code) };
    emit();
  }

  async function send(args: CommandArgs<D>): Promise<void> {
    rejected = null;
    closeProbe();
    const built = commandCreate(decl, (args ?? {}) as Record<string, unknown>);
    if (!built) return reject("invalid");
    const { data, links } = built;

    const rejectOffline = (o.offline ?? "reject") === "reject";
    if (rejectOffline && connectionStatus(core) !== "authenticated") return reject("offline");

    const rowId = id();
    if (inflight++ === 0) shown = row;
    let refused: RejectedCode | null = null;
    try {
      emit();
      const chunk = (tx as any)[spec.entity][rowId].create(data);
      const res = (await core.transact(Object.keys(links).length > 0 ? chunk.link(links) : chunk)) as
        | { status?: string }
        | undefined;
      // The connection dropped between the check and the send: the SDK queued the row for later.
      if (rejectOffline && res?.status === "enqueued") refused = "offline";
    } catch (e) {
      refused = rejectionCode(e);
    } finally {
      inflight--;
    }
    if (refused) {
      rejected = { code: refused, message: message(refused) };
      if (refused === "offline" && !destroyed) probe(rowId);
    } else if (!latestMode && !destroyed) {
      sentId = rowId;
      // Until the subscription delivers it, show the row as written (the server accepted it).
      row = { ...data, id: rowId };
      follow(byId(rowId));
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
    current: view,
    setLatest,
    destroy() {
      destroyed = true;
      follow(null);
      closeProbe();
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
