import { describe, expect, test } from "bun:test";
import { InstantAPIError } from "@instantdb/admin";
import { classifyInstantError, InstantStore, isTripleConflict, toEpochMs } from "./instant-store";
import { StoreExistsError, StoreMissingError, StoreRejectedError, StoreTransientError, StoreUniqueError } from "./store";

const api = (status: number, type: string, message = "") => new InstantAPIError({ status, body: { type, message } as any });

describe("classifyInstantError", () => {
  test("maps server refusals to the Store classes, without copying the message", () => {
    const exists = classifyInstantError(api(400, "validation-failed", "Validation failed for tx-step: Creating entities that exist: x"));
    expect(exists).toBeInstanceOf(StoreExistsError);
    expect(exists.message).not.toContain(": x");
    expect(classifyInstantError(api(400, "validation-failed", "Updating entities that don't exist: x"))).toBeInstanceOf(StoreMissingError);
    expect(classifyInstantError(api(400, "record-not-unique", "Record not unique"))).toBeInstanceOf(StoreUniqueError);
    expect(classifyInstantError(api(400, "validation-failed", "Missing required attribute"))).toBeInstanceOf(StoreRejectedError);
    expect(classifyInstantError(api(403, "permission-denied"))).toBeInstanceOf(StoreRejectedError);
  });

  test("network, 5xx, 408 and 429 are transient; Store errors pass through", () => {
    for (const e of [new TypeError("fetch failed"), api(500, "x"), api(502, "x"), api(408, "x"), api(429, "rate-limited"), "weird"]) {
      expect(classifyInstantError(e)).toBeInstanceOf(StoreTransientError);
    }
    const u = new StoreUniqueError("x");
    expect(classifyInstantError(u)).toBe(u);
  });
});

describe("InstantStore.subscribePending re-delivery (v1 logic)", () => {
  type Cb = (payload: any) => void;
  function fakeDb() {
    const subs: { cb: Cb; closed: boolean }[] = [];
    return {
      subs,
      config: { schema: { links: { l: { forward: { on: "pedidos", has: "one", label: "grupo" } } } } },
      subscribeQuery(_q: unknown, cb: Cb) {
        const s = { cb, closed: false };
        subs.push(s);
        return { close: () => void (s.closed = true) };
      },
    };
  }
  function fakeTimers() {
    const t = { now: 0, pending: [] as { at: number; fn: () => void; id: number }[], seq: 0 };
    return {
      t,
      set: (fn: () => void, ms: number) => {
        const id = ++t.seq;
        t.pending.push({ at: t.now + ms, fn, id });
        return id;
      },
      clear: (h: unknown) => void (t.pending = t.pending.filter((p) => p.id !== h)),
      advance(ms: number) {
        t.now += ms;
        const due = t.pending.filter((p) => p.at <= t.now);
        t.pending = t.pending.filter((p) => p.at > t.now);
        for (const p of due) p.fn();
      },
    };
  }
  const row = (id: string) => ({ id, status: "pending", createdAt: 1, attempts: 0, grupo: "g" });

  test("an error reopens after the backoff; the stale subscription cannot deliver; backoff resets on delivery", () => {
    const db = fakeDb();
    const timers = fakeTimers();
    const logs: { ev: string; f: Record<string, unknown> }[] = [];
    const store = new InstantStore(db as any, {
      entities: ["pedidos"],
      uniqueAttrs: {},
      timers,
      log: (ev, f) => logs.push({ ev, f }),
    });
    const seen: string[][] = [];
    const off = store.subscribePending("pedidos", (rows) => seen.push(rows.map((r) => r.id)));
    expect(db.subs.length).toBe(1);
    db.subs[0]!.cb({ type: "error", error: new TypeError("socket down") });
    expect(db.subs[0]!.closed).toBe(true);
    expect(logs[0]).toEqual({ ev: "ic.store.subscription_error", f: { entity: "pedidos", errorClass: "TypeError" } });
    timers.advance(999);
    expect(db.subs.length).toBe(1);
    timers.advance(1);
    expect(db.subs.length).toBe(2);
    // stale subscription delivering after the reopen is ignored
    db.subs[0]!.cb({ type: "ok", data: { pedidos: [row("stale")] } });
    db.subs[1]!.cb({ type: "ok", data: { pedidos: [row("a")] } });
    expect(seen).toEqual([["a"]]);
    // second error after a good delivery: backoff back to 1 s
    db.subs[1]!.cb({ type: "error", error: new Error("x") });
    timers.advance(1000);
    expect(db.subs.length).toBe(3);
    // more errors without a delivery in between: 2 s, then 5 s
    db.subs[2]!.cb({ type: "error", error: new Error("x") });
    timers.advance(1999);
    expect(db.subs.length).toBe(3);
    timers.advance(1);
    expect(db.subs.length).toBe(4);
    db.subs[3]!.cb({ type: "error", error: new Error("x") });
    timers.advance(4999);
    expect(db.subs.length).toBe(4);
    timers.advance(1);
    expect(db.subs.length).toBe(5);
    off();
    expect(db.subs[4]!.closed).toBe(true);
    db.subs[4]!.cb({ type: "ok", data: { pedidos: [row("late")] } });
    expect(seen).toEqual([["a"]]);
  });

  test("unsubscribing during the backoff cancels the reopen; a throwing handler is logged, not fatal", () => {
    const db = fakeDb();
    const timers = fakeTimers();
    const logs: string[] = [];
    const store = new InstantStore(db as any, { entities: ["pedidos"], uniqueAttrs: {}, timers, log: (ev) => logs.push(ev) });
    const off = store.subscribePending("pedidos", () => {
      throw new Error("handler");
    });
    db.subs[0]!.cb({ type: "ok", data: { pedidos: [row("a")] } });
    expect(logs).toContain("ic.store.subscription_handler_error");
    db.subs[0]!.cb({ type: "error", error: new Error("x") });
    off();
    timers.advance(60_000);
    expect(db.subs.length).toBe(1);
  });
});

describe("R10: triple conflict vs genuine unique violation", () => {
  const triples = () =>
    new InstantAPIError({ status: 400, body: { type: "record-not-unique", message: "Record not unique", hint: { "record-type": "triples" } } as any });
  const genuine = () =>
    new InstantAPIError({
      status: 400,
      body: {
        type: "record-not-unique",
        message: "`key` is a unique attribute on `icSteps` and an entity already exists with `icSteps.key` = \"x\"",
        hint: { "record-type": "triple", "attr-id": "a1", etype: "icSteps", label: "key", value: "x" },
      } as any,
    });

  test("classify: genuine is StoreUniqueError; triple conflict is transient, never Unique", () => {
    expect(isTripleConflict(triples())).toBe(true);
    expect(isTripleConflict(genuine())).toBe(false);
    expect(classifyInstantError(genuine())).toBeInstanceOf(StoreUniqueError);
    const t = classifyInstantError(triples());
    expect(t).toBeInstanceOf(StoreTransientError);
    expect(t).not.toBeInstanceOf(StoreUniqueError);
  });

  function storeWith(results: (Error | null)[]) {
    const sent: unknown[] = [];
    const waits: number[] = [];
    const logs: string[] = [];
    const db = {
      config: { schema: { links: {} } },
      tx: new Proxy({}, { get: (_t, e) => new Proxy({}, { get: (_u, id) => ({ create: (d: unknown) => ({ e, id, d }) }) }) }),
      transact: async (chunks: unknown) => {
        sent.push(chunks);
        const r = results.shift();
        if (r) throw r;
      },
    };
    const store = new InstantStore(db as any, {
      entities: [],
      uniqueAttrs: {},
      sleep: async (ms) => void waits.push(ms),
      random: () => 0.5,
      log: (ev) => logs.push(ev),
    });
    return { store, sent, waits, logs };
  }
  const op = { op: "createCronRun" as const, row: { id: "r", key: "r", name: "c", scheduledFor: 1, status: "pending" as const, availableAt: 1, attempts: 0, errorCode: null, createdAt: 1, finishedAt: null } };

  test("a triple conflict resends the same transaction and succeeds", async () => {
    const { store, sent, waits, logs } = storeWith([triples(), triples(), null]);
    await store.transact([op]);
    expect(sent.length).toBe(3);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[2]).toEqual(sent[0]);
    expect(waits).toEqual([60, 60]);
    for (const w of waits) expect(w >= 20 && w <= 100).toBe(true);
    expect(logs.filter((l) => l === "ic.store.triple_conflict_resend").length).toBe(2);
  });

  test("still conflicting after 3 resends: StoreTransientError", async () => {
    const { store, sent } = storeWith([triples(), triples(), triples(), triples(), null]);
    const e = await store.transact([op]).catch((x) => x);
    expect(e).toBeInstanceOf(StoreTransientError);
    expect(sent.length).toBe(4);
  });

  test("a genuine violation (also after a resend) is StoreUniqueError, not resent again", async () => {
    const a = storeWith([genuine()]);
    expect(await a.store.transact([op]).catch((x) => x)).toBeInstanceOf(StoreUniqueError);
    expect(a.sent.length).toBe(1);
    const b = storeWith([triples(), genuine()]);
    expect(await b.store.transact([op]).catch((x) => x)).toBeInstanceOf(StoreUniqueError);
    expect(b.sent.length).toBe(2);
  });
});

describe("date attributes (R13)", () => {
  test("toEpochMs normalizes what the SDK returns for i.date()", () => {
    expect(toEpochMs(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(toEpochMs("2023-11-14T22:13:20.000Z")).toBe(1_700_000_000_000);
    expect(toEpochMs("1700000000000")).toBe(1_700_000_000_000);
    expect(toEpochMs(new Date(1_700_000_000_000))).toBe(1_700_000_000_000);
    expect(toEpochMs(null)).toBeNull();
    expect(toEpochMs(undefined)).toBeUndefined();
  });

  test("command rows read createdAt/finishedAt as epoch ms", () => {
    const subs: ((p: any) => void)[] = [];
    const db = { config: { schema: { links: {} } }, subscribeQuery: (_q: unknown, cb: any) => (subs.push(cb), { close() {} }) };
    const store = new InstantStore(db as any, { entities: ["pedidos"], uniqueAttrs: {} });
    const seen: any[] = [];
    store.subscribePending("pedidos", (rows) => seen.push(...rows));
    subs[0]!({
      data: {
        pedidos: [
          { id: "a", status: "pending", createdAt: "2023-11-14T22:13:20.000Z", finishedAt: "2023-11-14T22:13:21.000Z", attempts: 0 },
        ],
      },
    });
    expect(seen[0].createdAt).toBe(1_700_000_000_000);
    expect(seen[0].finishedAt).toBe(1_700_000_001_000);
  });
});

test("command queries fetch only the ids of linked entities", async () => {
  const queries: any[] = [];
  const db = {
    config: { schema: { links: { l: { forward: { on: "pedidos", has: "one", label: "grupo" } } } } },
    subscribeQuery: (q: unknown) => (queries.push(q), { close() {} }),
    query: async (q: unknown) => (queries.push(q), { pedidos: [{ id: "a", status: "pending", createdAt: 1, attempts: 0, grupo: [{ id: "g1" }] }] }),
  };
  const store = new InstantStore(db as any, { entities: ["pedidos"], uniqueAttrs: {} });
  store.subscribePending("pedidos", () => {})();
  const row = await store.loadCommand("pedidos", "a");
  expect(row?.args).toEqual({ grupo: "g1" });
  for (const q of queries) expect(q.pedidos.grupo).toEqual({ $: { fields: ["id"] } });
});

