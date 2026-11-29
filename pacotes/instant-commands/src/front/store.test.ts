import { describe, expect, mock, test } from "bun:test";
import { sortear } from "../../testes/v2/app/schema";
import { init as initCore } from "@instantdb/core";
import { command } from "../define/command";
import { i } from "@instantdb/core";
import { connectionStatus, createCommandStore, extend, viewOf, type CommandView } from "./store";

type Sub = { q: any; cb: (r: any) => void };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Fake `InstantCoreDatabase`: records transactions and query subscriptions. */
function fakeCore(status = "authenticated") {
  const subs = new Set<Sub>();
  let next: (chunks: any) => Promise<unknown> = async () => ({ status: "synced" });
  const core = {
    _reactor: { status },
    transact: mock((chunks: any) => next(chunks)),
    subscribeQuery(q: any, cb: (r: any) => void) {
      const s = { q, cb };
      subs.add(s);
      return () => subs.delete(s);
    },
  };
  return {
    core,
    subs,
    willTransact(fn: (chunks: any) => Promise<unknown>) {
      next = fn;
    },
    /** Delivers `rows` of `sorteios` to every open subscription. */
    emit(rows: Record<string, unknown>[]) {
      for (const s of subs) s.cb({ data: { sorteios: rows } });
    },
  };
}

function track<D>(store: { subscribe(cb: (v: CommandView<D>) => void): () => void }) {
  const views: CommandView<D>[] = [];
  store.subscribe((v) => views.push(v));
  return { views, last: () => views[views.length - 1]! };
}

const apiError = (type: string) => Object.assign(new Error(type), { body: { type, message: type } });

describe("createCommandStore: send", () => {
  test("invalid input is rejected as invalid without transact", async () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear });
    const t = track(store);
    await store.send({ rodada: "x" } as any);
    expect(f.core.transact).not.toHaveBeenCalled();
    expect(t.last().rejected?.code).toBe("invalid");
    expect(t.last().rejected?.message).toBeString();
    expect(t.last().sending).toBe(false);
  });

  test("a non-integer unique arg is rejected as invalid", async () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear });
    const t = track(store);
    await store.send({ grupo: "g1", rodada: 1.5 });
    expect(f.core.transact).not.toHaveBeenCalled();
    expect(t.last().rejected?.code).toBe("invalid");
  });

  test("offline (connection not authenticated) is rejected as offline", async () => {
    const f = fakeCore("connecting");
    const store = createCommandStore({ core: f.core as any, decl: sortear });
    const t = track(store);
    await store.send({ grupo: "g1", rodada: 1 });
    expect(f.core.transact).not.toHaveBeenCalled();
    expect(t.last().rejected).toEqual({ code: "offline", message: expect.any(String) });
  });

  test('offline: "queue" sends anyway', async () => {
    const f = fakeCore("closed");
    f.willTransact(async () => ({ status: "enqueued" }));
    const store = createCommandStore({ core: f.core as any, decl: sortear, offline: "queue" });
    const t = track(store);
    await store.send({ grupo: "g1", rodada: 1 });
    expect(f.core.transact).toHaveBeenCalledTimes(1);
    expect(t.last().rejected).toBeNull();
  });

  test("writes a pending row with the unique value and the link, and no engine fields", async () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear });
    const before = Date.now();
    await store.send({ grupo: "g1", rodada: 3 });
    const ops = f.core.transact.mock.calls[0]![0].__ops;
    expect(ops).toHaveLength(2);
    const [op, entity, rowId, data] = ops[0];
    expect([op, entity]).toEqual(["create", "sorteios"]);
    expect(rowId).toBeString();
    expect(data).toEqual({ status: "pending", attempts: 0, createdAt: expect.any(Number), rodada: 3, chave: "g1:3" });
    expect(data.createdAt).toBeGreaterThanOrEqual(before);
    expect(ops[1]).toEqual(["link", "sorteios", rowId, { grupo: "g1" }]);
  });

  test("record-not-unique becomes duplicate with the declared message; sending goes back to false", async () => {
    const f = fakeCore();
    const d = deferred<unknown>();
    f.willTransact(() => d.promise);
    const store = createCommandStore({ core: f.core as any, decl: sortear });
    const t = track(store);
    const p = store.send({ grupo: "g1", rodada: 1 });
    expect(t.last().sending).toBe(true);
    d.reject(apiError("record-not-unique"));
    await p;
    expect(t.last().rejected).toEqual({ code: "duplicate", message: "Já existe um pedido de sorteio para esta rodada." });
    expect(t.last().sending).toBe(false);
  });

  test("rate-limited becomes rateLimited; permission-denied becomes denied with the English default", async () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear });
    const t = track(store);
    f.willTransact(() => Promise.reject(apiError("rate-limited")));
    await store.send({ grupo: "g1", rodada: 1 });
    expect(t.last().rejected).toEqual({ code: "rateLimited", message: "Muitos pedidos de sorteio em pouco tempo." });
    f.willTransact(() => Promise.reject(apiError("permission-denied")));
    await store.send({ grupo: "g1", rodada: 1 });
    expect(t.last().rejected).toEqual({ code: "denied", message: "You are not allowed to do this." });
  });

  test("websocket-shaped errors (InstantError without body.type) are classified by their hint", async () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear });
    const t = track(store);
    const wsError = (message: string, hint: unknown) => Object.assign(new Error(message), { hint, traceId: "t1" });
    const cases: [Error, string][] = [
      [wsError("`chave` is a unique attribute on `sorteios` and an entity already exists", { "record-type": "triple", label: "chave" }), "duplicate"],
      [wsError("Your request exceeded the rate limit.", { "retry-after": 71, "remaining-tokens": 0 }), "rateLimited"],
      [wsError("Permission denied: not perms-pass?", { input: ["sorteios", "object"], expected: "perms-pass?" }), "denied"],
      [wsError("something else", undefined), "invalid"],
      [apiError("user-changed"), "invalid"],
      [apiError("permission-evaluation-failed"), "denied"],
      [Object.assign(new Error("Invalid value for attribute 'rodada'"), { name: "TransactionValidationError" }), "invalid"],
      [new Error("transaction timed out"), "offline"],
    ];
    for (const [err, code] of cases) {
      f.willTransact(() => Promise.reject(err));
      await store.send({ grupo: "g1", rodada: 1 });
      expect(t.last().rejected?.code).toBe(code as any);
    }
  });

  test("a timeout is offline, but the row is watched and adopted if it lands", async () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear });
    const t = track(store);
    f.willTransact(() => Promise.reject(new Error("transaction timed out")));
    await store.send({ grupo: "g1", rodada: 1 });
    const rowId = f.core.transact.mock.calls[0]![0].__ops[0][2];
    expect(t.last()).toMatchObject({ id: null, rejected: { code: "offline" } });
    expect([...f.subs].map((s) => s.q)).toEqual([{ sorteios: { $: { where: { id: rowId } } } }]);
    f.emit([]);
    expect(t.last().rejected?.code).toBe("offline");
    f.emit([{ id: rowId, status: "pending", createdAt: 1, attempts: 0 }]);
    expect(t.last()).toMatchObject({ id: rowId, status: "pending", rejected: null, canSend: false });
    // The probe became the followed subscription.
    expect(f.subs.size).toBe(1);
    store.destroy();
    expect(f.subs.size).toBe(0);
  });

  test('an "enqueued" result under offline: "reject" is offline (the SDK queued it), and the row is watched', async () => {
    const f = fakeCore();
    f.willTransact(async () => ({ status: "enqueued" }));
    const store = createCommandStore({ core: f.core as any, decl: sortear, latest: { grupo: "g1" } });
    const t = track(store);
    await store.send({ grupo: "g1", rodada: 1 });
    const rowId = f.core.transact.mock.calls[0]![0].__ops[0][2];
    expect(t.last().rejected?.code).toBe("offline");
    expect(f.subs.size).toBe(2); // latest + probe
    f.emit([{ id: rowId, status: "pending", createdAt: 1, attempts: 0 }]);
    expect(t.last()).toMatchObject({ id: rowId, rejected: null, open: true });
    expect(f.subs.size).toBe(1);
  });

  test("never throws, even when transact throws synchronously or fails without a body", async () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear });
    const t = track(store);
    f.core.transact.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    await store.send({ grupo: "g1", rodada: 1 });
    expect(t.last().rejected?.code).toBe("offline");
    f.willTransact(() => Promise.reject(new Error("timeout")));
    await store.send({ grupo: "g1", rodada: 1 });
    expect(t.last().rejected?.code).toBe("offline");
    expect(t.last().sending).toBe(false);
  });

  test("a new send clears the previous rejection", async () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear });
    const t = track(store);
    f.willTransact(() => Promise.reject(apiError("record-not-unique")));
    await store.send({ grupo: "g1", rodada: 1 });
    f.willTransact(async () => ({ status: "synced" }));
    await store.send({ grupo: "g1", rodada: 2 });
    expect(t.last().rejected).toBeNull();
  });
});

describe("createCommandStore: state", () => {
  test("canSend is false while sending or open", async () => {
    const f = fakeCore();
    const d = deferred<unknown>();
    f.willTransact(() => d.promise);
    const store = createCommandStore({ core: f.core as any, decl: sortear });
    const t = track(store);
    expect(t.last().canSend).toBe(true);
    const p = store.send({ grupo: "g1", rodada: 1 });
    expect(t.last()).toMatchObject({ sending: true, canSend: false });
    d.resolve({ status: "synced" });
    await p;
    const rowId = f.core.transact.mock.calls[0]![0].__ops[0][2];
    f.emit([{ id: rowId, status: "pending", createdAt: 1, attempts: 0 }]);
    expect(t.last()).toMatchObject({ id: rowId, sending: false, status: "pending", open: true, canSend: false });
    f.emit([{ id: rowId, status: "running", phase: "pares", createdAt: 1, attempts: 1 }]);
    expect(t.last()).toMatchObject({ open: true, running: true, phase: "pares", canSend: false });
    f.emit([{ id: rowId, status: "done", result: { pares: 4 }, createdAt: 1, attempts: 1 }]);
    expect(t.last()).toMatchObject({ open: false, done: true, failed: false, result: { pares: 4 }, error: null, canSend: true });
  });

  test("without latest it follows the sent id, only after the server confirms", async () => {
    const f = fakeCore();
    const d = deferred<unknown>();
    f.willTransact(() => d.promise);
    const store = createCommandStore({ core: f.core as any, decl: sortear });
    const t = track(store);
    expect(f.subs.size).toBe(0);
    const p = store.send({ grupo: "g1", rodada: 1 });
    const rowId = f.core.transact.mock.calls[0]![0].__ops[0][2];
    // The optimistic row is not shown while sending.
    f.emit([{ id: rowId, status: "pending", createdAt: 1, attempts: 0 }]);
    expect(t.last().status).toBeNull();
    d.resolve({ status: "synced" });
    await p;
    // Confirmed: shown as written (pending) until the subscription delivers the row, so canSend stays false.
    expect(t.last()).toMatchObject({ id: rowId, status: "pending", sending: false, canSend: false });
    expect([...f.subs].map((s) => s.q)).toEqual([{ sorteios: { $: { where: { id: rowId } } } }]);
    f.emit([{ id: rowId, status: "running", createdAt: 1, attempts: 1 }]);
    expect(t.last()).toMatchObject({ id: rowId, status: "running", open: true });
  });

  test("latest queries the newest command of the scope by createdAt", () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear, latest: { grupo: "g1" } });
    const t = track(store);
    expect([...f.subs].map((s) => s.q)).toEqual([
      { sorteios: { $: { where: { "grupo.id": "g1" }, order: { createdAt: "desc" }, limit: 1 } } },
    ]);
    f.emit([{ id: "s1", status: "failed", errorCode: "RODADA_INVALIDA", error: "Rodada inválida.", createdAt: 1, attempts: 1 }]);
    expect(t.last()).toMatchObject({ id: "s1", failed: true, error: { code: "RODADA_INVALIDA", message: "Rodada inválida." } });
    store.destroy();
    expect(f.subs.size).toBe(0);
  });

  test("latest holds the previous view while sending (no optimistic flicker)", async () => {
    const f = fakeCore();
    const d = deferred<unknown>();
    f.willTransact(() => d.promise);
    const store = createCommandStore({ core: f.core as any, decl: sortear, latest: { grupo: "g1" } });
    const t = track(store);
    f.emit([{ id: "old", status: "done", result: { pares: 2 }, createdAt: 1, attempts: 1 }]);
    const p = store.send({ grupo: "g1", rodada: 2 });
    const rowId = f.core.transact.mock.calls[0]![0].__ops[0][2];
    f.emit([{ id: rowId, status: "pending", createdAt: 2, attempts: 0 }]);
    expect(t.last()).toMatchObject({ id: "old", sending: true });
    d.reject(apiError("record-not-unique"));
    f.emit([{ id: "old", status: "done", result: { pares: 2 }, createdAt: 1, attempts: 1 }]);
    await p;
    expect(t.last()).toMatchObject({ id: "old", done: true, rejected: { code: "duplicate" } });
  });

  test("an error without a stored message falls back to the declared errors, then defaultErrorMessage", () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear, latest: { grupo: "g1" } });
    const t = track(store);
    f.emit([{ id: "s1", status: "failed", errorCode: "GRUPO_INEXISTENTE", createdAt: 1, attempts: 1 }]);
    expect(t.last().error).toEqual({ code: "GRUPO_INEXISTENTE", message: "O grupo não existe mais." });
    f.emit([{ id: "s1", status: "failed", createdAt: 1, attempts: 1 }]);
    expect(t.last().error).toEqual({ code: "UNEXPECTED", message: "Não foi possível concluir o sorteio. Tente de novo." });
  });

  test("latest with a missing value follows nothing", () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear, latest: { grupo: undefined } });
    expect(f.subs.size).toBe(0);
    store.destroy();
  });

  test("setLatest re-targets: undefined → value → another value, resetting the view; same scope is a no-op", () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear, latest: null });
    const t = track(store);
    const q = (g: string) => ({ sorteios: { $: { where: { "grupo.id": g }, order: { createdAt: "desc" }, limit: 1 } } });
    store.setLatest({ grupo: undefined });
    expect(f.subs.size).toBe(0);
    store.setLatest({ grupo: "a" });
    expect([...f.subs].map((s) => s.q)).toEqual([q("a")]);
    f.emit([{ id: "sa", status: "running", createdAt: 1, attempts: 1 }]);
    expect(t.last()).toMatchObject({ id: "sa", running: true });
    const subA = [...f.subs][0];
    store.setLatest({ grupo: "a" });
    expect([...f.subs][0]).toBe(subA);
    store.setLatest({ grupo: "b" });
    expect([...f.subs].map((s) => s.q)).toEqual([q("b")]);
    expect(t.last()).toMatchObject({ id: null, status: null, canSend: true });
    f.emit([{ id: "sb", status: "done", createdAt: 1, attempts: 1 }]);
    expect(t.last()).toMatchObject({ id: "sb", done: true });
    store.setLatest(undefined);
    expect(f.subs.size).toBe(0);
    expect(t.last().id).toBeNull();
  });

  test("a real core client exposes _reactor.status (the offline check depends on it)", () => {
    const core = initCore({ appId: "00000000-0000-0000-0000-000000000000" });
    try {
      expect(connectionStatus(core)).toBeOneOf(["connecting", "opened", "authenticated", "closed", "errored"]);
    } finally {
      core.shutdown();
    }
  });

  test("subscribe delivers the current view at once and unsubscribe stops updates", () => {
    const f = fakeCore();
    const store = createCommandStore({ core: f.core as any, decl: sortear, latest: { grupo: "g1" } });
    const seen: unknown[] = [];
    const off = store.subscribe((v) => seen.push(v));
    expect(seen).toHaveLength(1);
    off();
    f.emit([{ id: "s1", status: "pending", createdAt: 1, attempts: 0 }]);
    expect(seen).toHaveLength(1);
  });
});

describe("extend", () => {
  test("throws on a key the db already has, and replaces only its own earlier member", () => {
    expect(() => extend({ useCommand: () => 0 }, "useCommand", () => 1)).toThrow(
      'instant-commands: "useCommand" already exists on db',
    );
    const db = extend({} as Record<string, unknown>, "commandStore", () => 1);
    const again = () => 2;
    expect(extend(db, "commandStore", again).commandStore as unknown).toBe(again);
  });
});

describe("viewOf: EXPIRED and CANCELLED (R14/R15)", () => {
  const o = { sending: false, rejected: null, id: null };
  test("EXPIRED gets its own default message (device clock), not defaultErrorMessage", () => {
    const v = viewOf(sortear, { id: "x", status: "failed", errorCode: "EXPIRED", error: "Não foi possível concluir o sorteio. Tente de novo." }, o);
    expect(v.error).toEqual({
      code: "EXPIRED",
      message: "The request expired before it could run. Check your device clock and try again.",
    });
  });

  test("EXPIRED uses the declaration's expiredMessage when given", () => {
    const decl = command({
      entity: "exp",
      args: {},
      allow: { create: "true", view: "true" },
      defaultErrorMessage: "x",
      expiredMessage: "Expirou; confira o relógio.",
    });
    expect(viewOf(decl, { id: "x", status: "failed", errorCode: "EXPIRED" }, o).error).toEqual({
      code: "EXPIRED",
      message: "Expirou; confira o relógio.",
    });
  });

  test("cancelled maps to code CANCELLED with the default message, ignoring stale error fields", () => {
    const v = viewOf(sortear, { id: "x", status: "cancelled", errorCode: "UNEXPECTED", error: "old" }, o);
    expect(v.error).toEqual({ code: "CANCELLED", message: "The request was cancelled." });
    expect(v.failed).toBe(false);
  });

  test("expiredMessage must be a non-empty string", () => {
    expect(() =>
      command({ entity: "exp2", args: { n: i.number() }, allow: { create: "true", view: "true" }, defaultErrorMessage: "x", expiredMessage: "" }),
    ).toThrow(/expiredMessage/);
  });
});

