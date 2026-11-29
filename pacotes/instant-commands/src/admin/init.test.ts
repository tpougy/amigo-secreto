import { afterEach, describe, expect, test } from "bun:test";
import { i } from "@instantdb/core";
import { command } from "../define/command";
import { schema } from "../define/schema";
import { MemoryStore } from "../engine/memory-store";
import { CommandDefinitionError } from "../errors";
import { commit, cron, done, handler, type Passo } from "./handler";
import { init } from "./init";
import { z } from "zod";

const pedir = command({
  entity: "pedidos",
  args: { n: i.number() },
  allow: { create: "true", view: "true" },
  errors: { RUIM: "Ruim." },
  defaultErrorMessage: "Falhou.",
  deadline: "5m",
  maxQueueAge: null,
});
const outro = command({ entity: "outros", args: {}, allow: { create: "true", view: "true" }, defaultErrorMessage: "x" });
const app = schema({ entities: {}, commands: { pedir, outro } });

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

function setup(o: { signals?: boolean } = {}) {
  const store = new MemoryStore();
  const db = init({ appId: "00000000-0000-0000-0000-000000000000", adminToken: "x", schema: app });
  const exits: number[] = [];
  const start = (extra: Record<string, unknown> = {}) =>
    db.startWorker({
      wrapStore: () => store,
      handleSignals: o.signals ?? false,
      exit: (code) => exits.push(code),
      pollMs: 60_000,
      log: () => {},
      ...extra,
    });
  stops.push(() => db.stopWorker());
  return { db, store, exits, start };
}

const seed = (store: MemoryStore, entity: string, id: string, args: Record<string, unknown> = {}) =>
  store.seedCommand({ id, entity, status: "pending", createdAt: store.now(), attempts: 0, args });

describe("handler()", () => {
  test("builds the engine shape from the declaration", () => {
    const step = (s: Passo<typeof pedir>) => s.done([], null);
    const def = handler(pedir, { retry: "longo", queue: { by: "n" }, steps: { step }, async run() {} });
    expect(def.command).toMatchObject({
      name: "pedir",
      entity: "pedidos",
      errors: { RUIM: "Ruim." },
      defaultErrorMessage: "Falhou.",
      deadlineMs: 300_000,
      maxQueueAgeMs: null,
    });
    expect(def.command.uniqueAttr).toBeUndefined();
    expect(def.retry.maximumAttempts).toBe(300);
    expect(def.queueBy).toBe("n");
    expect(def.steps.step as unknown).toBe(step);
  });

  test("refuses step keys starting with $ and a queue.by that is not an arg", () => {
    expect(() => handler(pedir, { steps: { $end: () => 1 } as any, async run() {} })).toThrow(CommandDefinitionError);
    expect(() => handler(pedir, { queue: { by: "x" as any }, steps: {}, async run() {} })).toThrow(/queue\.by/);
  });

  test("commit and done helpers match s.commit / s.done", async () => {
    const { db, store, start } = setup();
    const seen: unknown[] = [];
    db.handle(
      handler(pedir, {
        steps: { a: () => commit([], { x: 1 }), b: () => done([], { ok: true }) },
        async run(ctx) {
          seen.push(await ctx.steps.a());
          return ctx.steps.b();
        },
      }),
    );
    db.handle(handler(outro, { steps: {}, async run() {} }));
    await start({ devReplayTwice: false });
    seed(store, "pedidos", "p1", { n: 1 });
    await waitFor(() => store.commands.get("pedidos:p1")?.status === "done");
    expect(seen).toEqual([{ x: 1 }]);
    expect((store.commands.get("pedidos:p1") as any).result).toEqual({ ok: true });
  });
});

describe("ctx.schedule.after", () => {
  test("a scheduled command with unique carries its unique value; the same args again collide", async () => {
    const origem = command({ entity: "origens", args: { n: i.number() }, allow: { create: "true", view: "true" }, defaultErrorMessage: "x" });
    const agendado = command({
      entity: "agendados",
      args: { n: i.number() },
      unique: { args: ["n"] },
      allow: { create: "true", view: "true" },
      defaultErrorMessage: "x",
    });
    const app2 = schema({ entities: {}, commands: { origem, agendado } });
    const store = new MemoryStore({ uniqueAttrs: { agendados: "uniqueKey" } });
    const db = init({ appId: "00000000-0000-0000-0000-000000000000", adminToken: "x", schema: app2 });
    stops.push(() => db.stopWorker());
    db.handle(
      handler(origem, {
        retry: { maximumAttempts: 1, initialInterval: "1ms" },
        steps: {},
        async run(ctx, { n }) {
          return done([ctx.schedule.after("1h", agendado, { n }, { key: "a" })], null);
        },
      }),
    );
    db.handle(handler(agendado, { steps: {}, async run() {} }));
    await db.startWorker({ wrapStore: () => store, handleSignals: false, pollMs: 60_000, log: () => {}, devReplayTwice: false });

    seed(store, "origens", "o1", { n: 5 });
    await waitFor(() => store.commands.get("origens:o1")?.status === "done");
    const agendados = () => [...store.commands.values()].filter((c) => c.entity === "agendados");
    expect(agendados()).toHaveLength(1);
    expect(agendados()[0]).toMatchObject({ status: "scheduled", uniqueValue: "5", args: { n: 5 } });

    // Another run scheduling the same args: the unique value is taken, so its done is refused (step error).
    seed(store, "origens", "o2", { n: 5 });
    await waitFor(() => store.commands.get("origens:o2")?.status === "failed");
    expect((store.commands.get("origens:o2") as any).errorCode).toBe("UNEXPECTED");
    expect(agendados()).toHaveLength(1);
  });
});

describe("handler()/cron(): retry validation (R11)", () => {
  test("an invalid retry policy is a definition error, up front", () => {
    expect(() => handler(pedir, { retry: { initialInterval: "1sec" }, steps: {}, async run() {} })).toThrow(
      CommandDefinitionError,
    );
    expect(() => handler(pedir, { retry: "rapido" as any, steps: {}, async run() {} })).toThrow(/retry/);
    expect(() => handler(pedir, { retry: { backoffCoefficient: 0 }, steps: {}, async run() {} })).toThrow(/retry/);
    expect(() => handler(pedir, { retry: { maximumAttempts: -1 }, steps: {}, async run() {} })).toThrow(/retry/);
    expect(() => cron({ name: "c", schedule: "* * * * *", retry: { maximumInterval: "1 minuto" }, async run() {} })).toThrow(
      CommandDefinitionError,
    );
  });
});

describe("handler(): result schema and schedule.after definition errors (R15)", () => {
  const comResultado = command({
    entity: "resultados",
    args: { n: i.number() },
    allow: { create: "true", view: "true" },
    result: z.object({ pares: z.number().int() }),
    defaultErrorMessage: "x",
  });
  async function start(h: ReturnType<typeof handler<any, any>>, extra: { entities?: Record<string, any> } = {}) {
    const store = new MemoryStore({ uniqueAttrs: { agendados2: "uniqueKey" } });
    const app2 = schema({ entities: {}, commands: { comResultado, ...(extra.entities ?? {}) } });
    const db = init({ appId: "00000000-0000-0000-0000-000000000000", adminToken: "x", schema: app2 });
    stops.push(() => db.stopWorker());
    const logs: { ev: string; f: Record<string, unknown> }[] = [];
    db.handle(h);
    for (const d of Object.values(extra.entities ?? {})) {
      if (d.entity !== h.command.entity) db.handle(handler(d, { steps: {}, async run() {} }));
    }
    if (h.command.entity !== "resultados") db.handle(handler(comResultado, { steps: {}, async run() { return { pares: 1 }; } }));
    await db.startWorker({ wrapStore: () => store, handleSignals: false, pollMs: 60_000, log: (ev, f) => logs.push({ ev, f }), devReplayTwice: false });
    return { store, logs };
  }

  test("an invalid result fails UNEXPECTED without retry and logs ic.invalid_result (count only)", async () => {
    const { store, logs } = await start(
      handler(comResultado, {
        steps: { fim: (s) => s.done([], { pares: 1.5 }) },
        async run(ctx) {
          return ctx.steps.fim();
        },
      }),
    );
    seed(store, "resultados", "r1", { n: 1 });
    await waitFor(() => store.commands.get("resultados:r1")?.status === "failed");
    const r = store.commands.get("resultados:r1") as any;
    expect(r).toMatchObject({ errorCode: "UNEXPECTED", attempts: 0 });
    expect(r.result ?? null).toBeNull();
    const ev = logs.find((l) => l.ev === "ic.invalid_result");
    expect(ev?.f).toMatchObject({ command: "r1", count: 1 });
    expect(JSON.stringify(ev?.f)).not.toContain("1.5");
  });

  test("an invalid result returned by run (implicit done) also fails", async () => {
    const { store } = await start(
      handler(comResultado, { steps: {}, async run() { return { pares: "três" } as any; } }),
    );
    seed(store, "resultados", "r2", { n: 1 });
    await waitFor(() => store.commands.get("resultados:r2")?.status === "failed");
    expect((store.commands.get("resultados:r2") as any).attempts).toBe(0);
  });

  test("a valid result passes (a one-off ctx.step done is validated too)", async () => {
    const { store } = await start(
      handler(comResultado, {
        steps: {},
        async run(ctx) {
          return ctx.step("fim", (s) => s.done([], { pares: 2 }));
        },
      }),
    );
    seed(store, "resultados", "r3", { n: 1 });
    await waitFor(() => store.commands.get("resultados:r3")?.status === "done");
    expect((store.commands.get("resultados:r3") as any).result).toEqual({ pares: 2 });
  });

  test("schedule.after with args the unique value refuses is a definition error (no retries)", async () => {
    const agendado2 = command({
      entity: "agendados2",
      args: { n: i.number() },
      unique: { args: ["n"] },
      allow: { create: "true", view: "true" },
      defaultErrorMessage: "x",
    });
    const origem2 = command({ entity: "origens2", args: { n: i.number() }, allow: { create: "true", view: "true" }, defaultErrorMessage: "x" });
    const { store, logs } = await start(
      handler(origem2, {
        steps: {},
        async run(ctx, { n }) {
          return done([ctx.schedule.after("1h", agendado2, { n: n + 0.5 }, { key: "a" })], null);
        },
      }),
      { entities: { origem2, agendado2 } },
    );
    seed(store, "origens2", "o1", { n: 1 });
    await waitFor(() => store.commands.get("origens2:o1")?.status === "failed");
    expect(store.commands.get("origens2:o1")).toMatchObject({ errorCode: "UNEXPECTED", attempts: 0 });
    expect(logs.some((l) => l.ev === "ic.definition_error" && l.f.errorClass === "CommandDefinitionError")).toBe(true);
  });
});

describe("cron()", () => {
  test("validates schedule and timezone up front", () => {
    expect(() => cron({ name: "c", schedule: "not a cron", async run() {} })).toThrow(CommandDefinitionError);
    expect(() => cron({ name: "c", schedule: "* * * * *", timezone: "Nowhere/Nada", async run() {} })).toThrow(
      CommandDefinitionError,
    );
    expect(() => cron({ name: "c", schedule: "* * * * *", steps: { $x: () => 1 }, async run() {} })).toThrow(/\$x/);
    const c = cron({ name: "c", schedule: "0 3 * * *", timezone: "America/Sao_Paulo", async run() {} });
    expect(c).toMatchObject({ name: "c", schedule: "0 3 * * *", timezone: "America/Sao_Paulo", steps: {} });
    expect(c.retry.maximumAttempts).toBe(10);
  });
});

describe("startWorker: built-in ic-history-cleanup", () => {
  const withHandlers = (db: ReturnType<typeof setup>["db"]) => {
    db.handle(handler(pedir, { steps: {}, async run() {} }));
    db.handle(handler(outro, { steps: {}, async run() {} }));
  };

  test("is registered by default with the documented defaults", async () => {
    const { db, store, start } = setup();
    withHandlers(db);
    await start();
    expect(store.schedules.get("ic-history-cleanup")).toMatchObject({ schedule: "0 5 * * *" });
  });

  test("options override the defaults", async () => {
    const { db, store, start } = setup();
    withHandlers(db);
    await start({ history: { schedule: "0 3 * * *", timezone: "America/Sao_Paulo" } });
    expect(store.schedules.get("ic-history-cleanup")).toMatchObject({ schedule: "0 3 * * *", timezone: "America/Sao_Paulo" });
  });

  test("history: false does not register it", async () => {
    const { db, store, start } = setup();
    withHandlers(db);
    await start({ history: false });
    expect(store.schedules.has("ic-history-cleanup")).toBe(false);
  });

  test("a user cron with the same name is a definition error", async () => {
    const { db, start } = setup();
    withHandlers(db);
    db.cron(cron({ name: "ic-history-cleanup", schedule: "0 1 * * *", async run() {} }));
    await expect(start()).rejects.toThrow(CommandDefinitionError);
    await start({ history: false });
  });

  test("invalid options are definition errors before starting", async () => {
    const { db, start } = setup();
    withHandlers(db);
    await expect(start({ history: { retentionDays: 0 } })).rejects.toThrow(CommandDefinitionError);
    await expect(start({ history: { schedule: "nope" } })).rejects.toThrow(CommandDefinitionError);
    await start();
  });
});

describe("init()", () => {
  test("startWorker lists every command without a handler", async () => {
    const { start } = setup();
    await expect(start()).rejects.toThrow(new Error("instant-commands: no handler for command(s): pedir, outro"));
  });

  test("handle refuses a duplicate and a command outside the schema", () => {
    const { db } = setup();
    db.handle(handler(pedir, { steps: {}, async run() {} }));
    expect(() => db.handle(handler(pedir, { steps: {}, async run() {} }))).toThrow(/already/);
    const fora = command({ entity: "fora", args: {}, allow: { create: "true", view: "true" }, defaultErrorMessage: "x" });
    expect(() => db.handle(handler(fora, { steps: {}, async run() {} }))).toThrow(/not in the schema/);
  });

  test("devReplayTwice follows NODE_ENV unless set explicitly", async () => {
    const runs = async (env: string, explicit?: boolean) => {
      const prev = process.env.NODE_ENV;
      process.env.NODE_ENV = env;
      try {
        const { db, store, start } = setup();
        let n = 0;
        db.handle(handler(pedir, { steps: {}, async run() { n++; } }));
        db.handle(handler(outro, { steps: {}, async run() {} }));
        await start(explicit === undefined ? {} : { devReplayTwice: explicit });
        seed(store, "pedidos", "p1", { n: 1 });
        await waitFor(() => store.commands.get("pedidos:p1")?.status === "done");
        await db.stopWorker();
        return n;
      } finally {
        process.env.NODE_ENV = prev;
      }
    };
    expect(await runs("development")).toBe(2);
    expect(await runs("production")).toBe(1);
    expect(await runs("production", true)).toBe(2);
    expect(await runs("development", false)).toBe(1);
  });

  test("SIGTERM stops the worker and exits 0, even when stopping throws", async () => {
    const { db, start, exits } = setup({ signals: true });
    db.handle(handler(pedir, { steps: {}, async run() {} }));
    db.handle(handler(outro, { steps: {}, async run() {} }));
    const before = process.listenerCount("SIGTERM");
    await start();
    expect(process.listenerCount("SIGTERM")).toBe(before + 1);
    const real = db.stopWorker;
    let stopped = 0;
    db.stopWorker = async () => {
      stopped++;
      await real();
      throw new Error("boom");
    };
    process.emit("SIGTERM");
    await waitFor(() => exits.length > 0);
    expect(stopped).toBe(1);
    expect(exits).toEqual([0]);
    expect(process.listenerCount("SIGTERM")).toBe(before);
    db.stopWorker = real;
  });

  test("stopWorker removes the signal handlers; startWorker twice is refused", async () => {
    const { db, start } = setup({ signals: true });
    db.handle(handler(pedir, { steps: {}, async run() {} }));
    db.handle(handler(outro, { steps: {}, async run() {} }));
    const before = process.listenerCount("SIGINT");
    await start();
    await expect(start()).rejects.toThrow(/already started/);
    await db.stopWorker();
    expect(process.listenerCount("SIGINT")).toBe(before);
    await db.stopWorker(); // no-op
  });
});

async function waitFor(cond: () => boolean, ms = 5_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}
