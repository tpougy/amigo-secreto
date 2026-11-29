import { describe, expect, test } from "bun:test";
import { DEFAULT_EXPIRED_MESSAGE } from "../define/types";
import { execute, type ExecuteOptions, type Outcome } from "./executor";
import type { HandlerDef, RunCtx, StepCtx } from "./handler-def";
import { runKeyFor, scheduledId, stepId } from "./ids";
import { MemoryStore } from "./memory-store";
import { resolveRetry } from "./retry";
import type { CommandRow, EngineOp } from "./store";

const ENTITY = "sorteios";
const NOW = 1_000_000;
const CHUNK = { chunk: "pares" };
const FAIL_CHUNK = { chunk: "liberar" };
const DEFAULT_MSG = "Não foi possível concluir o sorteio.";
const ERRORS = { GRUPO_INEXISTENTE: "Grupo não existe", GRUPO_ENCERRADO: "O grupo foi encerrado." };
const RK = runKeyFor(ENTITY, "c1", 500);
const END_ID = stepId(RK, "$end");

const row = (over: Partial<CommandRow> & Record<string, unknown> = {}): CommandRow => ({
  id: "c1",
  entity: ENTITY,
  status: "pending",
  createdAt: 500,
  attempts: 0,
  args: { grupo: "g1" },
  ...over,
});

type Hooks = {
  carregar?: (s: StepCtx, grupo: string) => unknown;
  gravar?: (s: StepCtx, carga: any, extra?: unknown[]) => unknown;
  run?: (ctx: RunCtx, args: Record<string, unknown>) => Promise<unknown>;
};

function makeDef(h: Hooks = {}, cmd: Partial<HandlerDef["command"]> = {}, rest: Partial<HandlerDef> = {}) {
  const calls = { carregar: 0, gravar: 0, run: 0 };
  const def: HandlerDef = {
    command: {
      name: "sorteio",
      entity: ENTITY,
      errors: ERRORS,
      defaultErrorMessage: DEFAULT_MSG,
      deadlineMs: 600_000,
      ...cmd,
    },
    retry: resolveRetry(),
    steps: {
      carregar: (s: StepCtx, grupo: string) => {
        calls.carregar++;
        return h.carregar ? h.carregar(s, grupo) : { grupo, n: 3 };
      },
      gravar: (s: StepCtx, carga: any, extra: unknown[] = []) => {
        calls.gravar++;
        return h.gravar ? h.gravar(s, carga, extra) : s.done([CHUNK, ...extra], { pares: carga.n });
      },
    },
    async run(ctx, args) {
      calls.run++;
      if (h.run) return h.run(ctx, args);
      const carga = await ctx.steps.carregar!(args.grupo);
      return ctx.steps.gravar!(carga);
    },
    ...rest,
  };
  return { def, calls };
}

const noTimers = { set: () => 0, clear: () => {} };

function setup(seed: CommandRow | null = row()) {
  const clock = { t: NOW };
  const store = new MemoryStore({ now: () => clock.t });
  if (seed) store.seedCommand(seed);
  const logs: { ev: string; f: Record<string, unknown> }[] = [];
  const writes: EngineOp[][] = [];
  const orig = store.transact.bind(store);
  store.transact = async (ops) => {
    writes.push(ops);
    return orig(ops);
  };
  const run = (def: HandlerDef, extra: Partial<ExecuteOptions> = {}): Promise<Outcome> =>
    execute({
      store,
      def,
      row: row(),
      db: {},
      now: () => clock.t,
      log: (ev, f) => logs.push({ ev, f }),
      timers: noTimers,
      ...extra,
    });
  const cmd = () => store.commands.get(`${ENTITY}:c1`) as (CommandRow & Record<string, any>) | undefined;
  const end = () => store.steps.get(END_ID);
  return { store, clock, logs, writes, run, cmd, end };
}

describe("step errors: attempts, backoff and exhaustion", () => {
  test("error in every step with 3 attempts: two retries (1 s, 2 s), then failed/UNEXPECTED with the default message", async () => {
    const { store, run, cmd, end } = setup();
    const { def } = makeDef({
      carregar: () => {
        throw new Error("boom");
      },
    });
    def.retry = resolveRetry({ maximumAttempts: 3 });

    expect(await run(def)).toEqual({ kind: "retry", at: NOW + 1000, code: "UNEXPECTED" });
    expect(cmd()).toMatchObject({ status: "running", attempts: 1, availableAt: NOW + 1000, errorCode: "UNEXPECTED" });

    expect(await run(def)).toEqual({ kind: "retry", at: NOW + 2000, code: "UNEXPECTED" });
    expect(cmd()).toMatchObject({ status: "running", attempts: 2, availableAt: NOW + 2000 });

    expect(await run(def)).toEqual({ kind: "failed", code: "UNEXPECTED" });
    expect(cmd()).toMatchObject({ status: "failed", errorCode: "UNEXPECTED", error: DEFAULT_MSG, finishedAt: NOW, phase: null });
    expect(end()?.outcome).toEqual({ status: "failed", errorCode: "UNEXPECTED" });
    // never the exception text
    expect(JSON.stringify([cmd(), [...store.steps.values()]])).not.toContain("boom");
  });

  test("retry stops at the deadline: backoff landing past deadlineAt fails UNEXPECTED (not EXPIRED)", async () => {
    const { run, cmd } = setup();
    const { def } = makeDef(
      {
        carregar: () => {
          throw new Error("boom");
        },
      },
      { deadlineMs: 1500 },
    );
    expect(await run(def)).toEqual({ kind: "retry", at: NOW + 1000, code: "UNEXPECTED" });
    expect(await run(def)).toEqual({ kind: "failed", code: "UNEXPECTED" });
    expect(cmd()?.status).toBe("failed");
  });

  test("transient on a step's transact: retry with errorCode UNEXPECTED, no terminal while attempts remain", async () => {
    const { store, run, cmd, end } = setup();
    const { def } = makeDef({
      carregar: (_s, grupo) => {
        store.inject({ kind: "transient", times: 1, on: "transact" });
        return { grupo, n: 3 };
      },
    });
    const out = await run(def);
    expect(out.kind).toBe("retry");
    expect(cmd()).toMatchObject({ status: "running", attempts: 1, errorCode: "UNEXPECTED" });
    expect(end()).toBeUndefined();
  });

  test("(Focus 2) transient 5 times on the initial read: five retries without counting attempts, then done", async () => {
    const { store, run, cmd } = setup();
    store.inject({ kind: "transient", times: 5, on: "read" });
    const { def, calls } = makeDef();
    for (let i = 0; i < 5; i++) {
      const out = await run(def);
      expect(out.kind).toBe("retry");
      expect((out as any).at).toBeGreaterThan(NOW);
      expect(cmd()?.attempts).toBe(0);
    }
    expect(calls.run).toBe(0);
    expect(await run(def)).toEqual({ kind: "done", result: { pares: 3 } });
    expect(cmd()?.attempts).toBe(0);
  });

  test("transient on the start write: retry without counting attempts", async () => {
    const { store, run, cmd } = setup();
    store.inject({ kind: "transient", times: 1, on: "transact" });
    const { def, calls } = makeDef();
    expect((await run(def)).kind).toBe("retry");
    expect(cmd()?.attempts).toBe(0);
    expect(calls.run).toBe(0);
    expect(await run(def)).toEqual({ kind: "done", result: { pares: 3 } });
  });
});

describe("failure terminal", () => {
  test('fail("GRUPO_ENCERRADO"): failed at once, message from errors, unique released, onFailure in the same transact', async () => {
    const { store, run, cmd, writes, end } = setup(row({ chave: "g1:2" }));
    const after: string[] = [];
    const { def } = makeDef(
      { gravar: (s) => s.fail("GRUPO_ENCERRADO") },
      { uniqueAttr: "chave" },
      { onFailure: () => [FAIL_CHUNK], afterFailure: (f) => void after.push(f.code) },
    );
    expect(await run(def)).toEqual({ kind: "failed", code: "GRUPO_ENCERRADO" });
    expect(cmd()).toMatchObject({
      status: "failed",
      errorCode: "GRUPO_ENCERRADO",
      error: "O grupo foi encerrado.",
      chave: "g1:2:erro:c1",
      attempts: 0,
      phase: null,
    });
    expect(store.businessLog).toEqual([FAIL_CHUNK]);
    const tx = writes.find((w) => w.some((o) => o.op === "createStep" && o.row.id === END_ID))!;
    expect(tx.some((o) => o.op === "business" && o.chunk === FAIL_CHUNK)).toBe(true);
    expect(tx.some((o) => o.op === "updateCommand" && o.data.chave === "g1:2:erro:c1" && o.data.status === "failed")).toBe(true);
    expect(end()?.outcome).toEqual({ status: "failed", errorCode: "GRUPO_ENCERRADO" });
    expect(after).toEqual(["GRUPO_ENCERRADO"]);
  });

  test("afterFailure throwing: logged with the class name only, outcome stays failed", async () => {
    const { run, logs } = setup();
    class Kaput extends Error {}
    const { def } = makeDef(
      { gravar: (s) => s.fail("GRUPO_ENCERRADO") },
      {},
      {
        afterFailure: () => {
          throw new Kaput("secret detail");
        },
      },
    );
    expect(await run(def)).toEqual({ kind: "failed", code: "GRUPO_ENCERRADO" });
    const ev = logs.find((l) => l.ev === "ic.after_failure_error")!;
    expect(ev.f.errorClass).toBe("Kaput");
    expect(JSON.stringify(logs)).not.toContain("secret detail");
  });

  for (const first of ["done", "fail"] as const) {
    test(`done and failed concurrent (${first} first): one wins, the row matches $end`, async () => {
      const { store, run, cmd, end } = setup(row({ chave: "g1:2" }));
      let n = 0;
      const { def } = makeDef(
        {
          gravar: (s, carga) => {
            const doDone = (n++ === 0) === (first === "done");
            return doDone ? s.done([CHUNK], { pares: carga.n }) : s.fail("GRUPO_ENCERRADO");
          },
        },
        { uniqueAttr: "chave" },
        { onFailure: () => [FAIL_CHUNK] },
      );
      const [a, b] = await Promise.all([run(def), run(def)]);
      const e = end()!.outcome!;
      expect(a).toEqual(b);
      expect(cmd()?.status).toBe(e.status);
      if (e.status === "done") {
        expect(store.businessLog).toEqual([CHUNK]);
        expect(cmd()?.chave).toBe("g1:2");
        expect(a).toEqual({ kind: "done", result: { pares: 3 } });
      } else {
        expect(store.businessLog).toEqual([FAIL_CHUNK]);
        expect(cmd()?.errorCode).toBe("GRUPO_ENCERRADO");
        expect(cmd()?.chave).toBe("g1:2:erro:c1");
        expect(a).toEqual({ kind: "failed", code: "GRUPO_ENCERRADO" });
      }
    });
  }
});

describe("deadline and queue age", () => {
  test("deadlineMs 1 s with the clock 2 s ahead between steps: failed/EXPIRED, next step never runs", async () => {
    const { clock, run, cmd } = setup();
    const { def, calls } = makeDef(
      {
        carregar: (_s, grupo) => {
          clock.t += 2000;
          return { grupo, n: 3 };
        },
      },
      { deadlineMs: 1000 },
    );
    expect(await run(def)).toEqual({ kind: "failed", code: "EXPIRED" });
    expect(calls.gravar).toBe(0);
    expect(cmd()).toMatchObject({ status: "failed", errorCode: "EXPIRED", error: DEFAULT_EXPIRED_MESSAGE });
  });

  test("deadlineAt already past at start: failed/EXPIRED without running", async () => {
    const { run } = setup(row({ status: "running", deadlineAt: NOW - 1 }));
    const { def, calls } = makeDef();
    expect(await run(def)).toEqual({ kind: "failed", code: "EXPIRED" });
    expect(calls.run).toBe(0);
  });

  test("maxQueueAgeMs 1 h and createdAt 2 h ago: failed/EXPIRED, run never called", async () => {
    const { run, cmd } = setup(row({ createdAt: NOW - 7_200_000 }));
    const { def, calls } = makeDef({}, { maxQueueAgeMs: 3_600_000 });
    expect(await run(def)).toEqual({ kind: "failed", code: "EXPIRED" });
    expect(calls.run).toBe(0);
    expect(cmd()?.status).toBe("failed");
  });

  test("maxQueueAge counts from runAt for a scheduled command", async () => {
    const { run } = setup(row({ status: "scheduled", createdAt: NOW - 7_200_000, runAt: NOW - 60_000 }));
    const { def } = makeDef({}, { maxQueueAgeMs: 3_600_000 });
    expect((await run(def)).kind).toBe("done");
  });

  test("maxQueueAge does not apply to a command that already started (running, in backoff)", async () => {
    const { run } = setup(row({ status: "running", createdAt: NOW - 7_200_000, attempts: 2 }));
    const { def } = makeDef({}, { maxQueueAgeMs: 3_600_000 });
    expect((await run(def)).kind).toBe("done");
  });
});

describe("sleep", () => {
  test('sleep("1h"): Outcome sleep, then after the clock advances the next step runs', async () => {
    const { store, clock, run, cmd, writes } = setup();
    const { def, calls } = makeDef({
      async run(ctx, args) {
        const carga = await ctx.steps.carregar!(args.grupo);
        await ctx.sleep("1h");
        return ctx.steps.gravar!(carga);
      },
    }, { deadlineMs: undefined });
    const until = NOW + 3_600_000;
    expect(await run(def)).toEqual({ kind: "sleep", until });
    expect(cmd()?.availableAt).toBe(until);
    expect(store.steps.get(stepId(RK, "sleep"))?.output).toEqual({ until });
    const sleepTx = writes.find((w) => w.some((o) => o.op === "createStep" && o.row.name === "sleep"))!;
    expect(sleepTx.some((o) => o.op === "updateCommand" && o.data.availableAt === until)).toBe(true);
    expect(calls.gravar).toBe(0);

    // before `until`: sleep again, no new step written
    const before = store.steps.size;
    expect(await run(def)).toEqual({ kind: "sleep", until });
    expect(store.steps.size).toBe(before);

    clock.t = until;
    expect(await run(def)).toEqual({ kind: "done", result: { pares: 3 } });
    expect(calls.carregar).toBe(1);
    expect(calls.gravar).toBe(1);
  });

  test("two sleeps get distinct names (sleep, sleep:1)", async () => {
    const { store, clock, run } = setup();
    const { def } = makeDef({
      async run(ctx) {
        await ctx.sleep(1000);
        await ctx.sleep(1000);
        return "ok";
      },
    });
    expect(await run(def)).toEqual({ kind: "sleep", until: NOW + 1000 });
    clock.t += 1000;
    expect(await run(def)).toEqual({ kind: "sleep", until: NOW + 2000 });
    expect(store.steps.has(stepId(RK, "sleep:1"))).toBe(true);
    clock.t += 1000;
    expect(await run(def)).toEqual({ kind: "done", result: "ok" });
  });
});

describe("cancellation", () => {
  test("cancelRequested between steps: cancelled, second step never runs, unique released", async () => {
    const { store, run, cmd, end } = setup(row({ chave: "g1:2" }));
    const { def, calls } = makeDef(
      {
        carregar: (_s, grupo) => {
          store.commands.get(`${ENTITY}:c1`)!.cancelRequested = true;
          return { grupo, n: 3 };
        },
      },
      { uniqueAttr: "chave" },
    );
    expect(await run(def)).toEqual({ kind: "cancelled" });
    expect(calls.gravar).toBe(0);
    expect(cmd()).toMatchObject({ status: "cancelled", finishedAt: NOW, phase: null, chave: "g1:2:erro:c1" });
    expect(end()?.outcome).toEqual({ status: "cancelled" });
  });

  test("cancelRequested at start: cancelled, run never called", async () => {
    const { run, cmd } = setup(row({ status: "scheduled", cancelRequested: true }));
    const { def, calls } = makeDef();
    expect(await run(def)).toEqual({ kind: "cancelled" });
    expect(calls.run).toBe(0);
    expect(cmd()?.status).toBe("cancelled");
  });
});

describe("schedule", () => {
  const LEMBRETE = { entity: "lembretes", name: "lembrete" };
  const SID = scheduledId(RK, "lembrete");

  test("schedule.after inside a done creates the scheduled command once, even with loseResponse", async () => {
    const { store, run } = setup();
    store.inject({ kind: "loseResponse", when: (ops) => ops.some((o) => o.op === "createCommand") });
    const { def } = makeDef({
      async run(ctx, args) {
        const carga = await ctx.steps.carregar!(args.grupo);
        const op = ctx.schedule.after("1h", LEMBRETE, { grupo: "g1" }, { key: "lembrete" });
        return ctx.steps.gravar!(carga, [op]);
      },
    });
    expect(await run(def)).toEqual({ kind: "done", result: { pares: 3 } });
    expect(await run(def)).toEqual({ kind: "gone" });
    const created = [...store.commands.values()].filter((c) => c.entity === "lembretes");
    expect(created.length).toBe(1);
    expect(created[0]).toMatchObject({ id: SID, status: "scheduled", runAt: NOW + 3_600_000, createdAt: NOW, attempts: 0, grupo: "g1" });
    expect(store.businessLog).toEqual([CHUNK]);
  });

  test("schedule.after shape and schedule.cancel op", async () => {
    const { run } = setup();
    let after: unknown;
    let cancel: unknown;
    const { def } = makeDef({
      async run(ctx) {
        after = ctx.schedule.after(new Date(NOW + 5000), LEMBRETE, { grupo: "g1" }, { key: "lembrete" });
        cancel = ctx.schedule.cancel(LEMBRETE, { key: "lembrete" });
        return null;
      },
    });
    await run(def);
    expect(after).toEqual({
      op: "createCommand",
      entity: "lembretes",
      id: SID,
      data: { grupo: "g1", status: "scheduled", runAt: NOW + 5000, createdAt: NOW, attempts: 0 },
    });
    expect(cancel).toEqual({ op: "updateCommand", entity: "lembretes", id: SID, data: { cancelRequested: true } });
  });

  test("schedule.cancel inside a commit marks the scheduled command", async () => {
    const { store, run } = setup();
    store.seedCommand({ id: SID, entity: "lembretes", status: "scheduled", createdAt: NOW, attempts: 0, args: {} });
    const { def } = makeDef({
      async run(ctx) {
        const op = ctx.schedule.cancel(LEMBRETE, { key: "lembrete" });
        await ctx.step("cancelar", (s: StepCtx) => s.commit([op], null));
        return null;
      },
    });
    expect((await run(def)).kind).toBe("done");
    expect(store.commands.get(`lembretes:${SID}`)?.cancelRequested).toBe(true);
    expect(store.businessLog).toEqual([]);
  });
});

describe("edge cases", () => {
  test("a sleep past the deadline ends as failed/EXPIRED on the next pick-up", async () => {
    const { clock, run } = setup();
    const { def } = makeDef(
      {
        async run(ctx) {
          await ctx.sleep("1h");
          return "ok";
        },
      },
      { deadlineMs: 60_000 },
    );
    expect((await run(def)).kind).toBe("sleep");
    clock.t += 3_600_000;
    expect(await run(def)).toEqual({ kind: "failed", code: "EXPIRED" });
  });

  test("onFailure throwing: retry (attempt counted), no terminal, logged with the class only", async () => {
    const { run, cmd, end, logs } = setup();
    const { def } = makeDef(
      { gravar: (s) => s.fail("GRUPO_ENCERRADO") },
      {},
      {
        onFailure: () => {
          throw new TypeError("private");
        },
      },
    );
    expect(await run(def)).toEqual({ kind: "retry", at: NOW + 1000, code: "UNEXPECTED" });
    expect(end()).toBeUndefined();
    expect(cmd()).toMatchObject({ status: "running", attempts: 1 });
    expect(logs.find((l) => l.ev === "ic.on_failure_error")?.f.errorClass).toBe("TypeError");
  });

  test("devReplayTwice with a terminal decided at start: no replay, no non-determinism error", async () => {
    const { run } = setup(row({ cancelRequested: true }));
    const { def } = makeDef();
    expect(await run(def, { devReplayTwice: true })).toEqual({ kind: "cancelled" });
  });

  test("devReplayTwice after cancellation between steps: deterministic", async () => {
    const { store, run, logs } = setup();
    const { def } = makeDef({
      carregar: (_s, grupo) => {
        store.commands.get(`${ENTITY}:c1`)!.cancelRequested = true;
        return { grupo, n: 3 };
      },
    });
    expect(await run(def, { devReplayTwice: true })).toEqual({ kind: "cancelled" });
    expect(logs.some((l) => l.ev === "ic.nondeterminism")).toBe(false);
  });

  test("deleted command on the retry write: gone", async () => {
    const { store, run } = setup();
    const { def } = makeDef({
      carregar: () => {
        store.deleteCommand(ENTITY, "c1");
        throw new Error("boom");
      },
    });
    expect(await run(def)).toEqual({ kind: "gone" });
  });
});

describe("business collision without a guard row (R9)", () => {
  for (const as of ["unique", "exists"] as const) {
    test(`done chunk refused as ${as} with no step row: step error (retry, then failed), never applied`, async () => {
      const { store, run, cmd, end } = setup();
      store.inject({ kind: "rejectBusiness", when: (c) => c === CHUNK, as });
      const { def } = makeDef();
      def.retry = resolveRetry({ maximumAttempts: 3 });
      expect((await run(def)).kind).toBe("retry");
      expect(cmd()).toMatchObject({ status: "running", attempts: 1, errorCode: "UNEXPECTED" });
      expect((await run(def)).kind).toBe("retry");
      expect(await run(def)).toEqual({ kind: "failed", code: "UNEXPECTED" });
      expect(store.businessLog).toEqual([]);
      expect(store.steps.get(stepId(RK, "gravar"))).toBeUndefined();
      expect(end()?.outcome).toEqual({ status: "failed", errorCode: "UNEXPECTED" });
    });

    test(`commit chunk refused as ${as} with no step row: retried, not memoized`, async () => {
      const { store, run } = setup();
      let refuse = true;
      store.inject({ kind: "rejectBusiness", when: (c) => refuse && c === CHUNK, as });
      const { def, calls } = makeDef({
        run: async (ctx) => {
          await ctx.step("gravarParcial", (s: StepCtx) => s.commit([CHUNK], { ok: true }));
          return ctx.steps.gravar!({ n: 1 });
        },
      });
      expect((await run(def)).kind).toBe("retry");
      expect(store.steps.get(stepId(RK, "gravarParcial"))).toBeUndefined();
      refuse = false;
      expect((await run(def)).kind).toBe("done");
      expect(store.businessLog).toEqual([CHUNK, CHUNK]);
      expect(calls.gravar).toBe(1);
    });
  }
});

describe("terminals that keep failing escalate (I1)", () => {
  const three = () => resolveRetry({ maximumAttempts: 3 });

  test("permanently rejected done chunk: failed/UNEXPECTED after the configured attempts, unique released", async () => {
    const { store, run, cmd, end } = setup(row({ chave: "g1:2" }));
    store.inject({ kind: "rejectBusiness", when: (c) => c === CHUNK, as: "missing" });
    const { def } = makeDef({}, { uniqueAttr: "chave" });
    def.retry = three();
    expect((await run(def)).kind).toBe("retry");
    expect((await run(def)).kind).toBe("retry");
    expect(await run(def)).toEqual({ kind: "failed", code: "UNEXPECTED" });
    expect(cmd()).toMatchObject({ status: "failed", errorCode: "UNEXPECTED", error: DEFAULT_MSG, chave: "g1:2:erro:c1" });
    expect(end()?.outcome).toEqual({ status: "failed", errorCode: "UNEXPECTED" });
    expect(store.businessLog).toEqual([]);
  });

  test("permanently rejected onFailure chunk: failed/UNEXPECTED after attempts, without the chunk", async () => {
    const { store, run, cmd, logs } = setup(row({ chave: "g1:2" }));
    store.inject({ kind: "rejectBusiness", when: (c) => c === FAIL_CHUNK, as: "rejected" });
    const { def } = makeDef(
      { gravar: (s) => s.fail("GRUPO_ENCERRADO") },
      { uniqueAttr: "chave" },
      { onFailure: () => [FAIL_CHUNK] },
    );
    def.retry = three();
    expect((await run(def)).kind).toBe("retry");
    expect((await run(def)).kind).toBe("retry");
    expect(await run(def)).toEqual({ kind: "failed", code: "UNEXPECTED" });
    expect(cmd()).toMatchObject({ status: "failed", errorCode: "UNEXPECTED", chave: "g1:2:erro:c1" });
    expect(store.businessLog).toEqual([]);
    expect(logs.some((l) => l.ev === "ic.on_failure_dropped")).toBe(true);
  });

  test("onFailure that always throws: failed/UNEXPECTED after attempts, without chunks", async () => {
    const { store, run, cmd, logs } = setup();
    const { def } = makeDef(
      { gravar: (s) => s.fail("GRUPO_ENCERRADO") },
      {},
      {
        onFailure: () => {
          throw new TypeError("nope");
        },
      },
    );
    def.retry = three();
    expect((await run(def)).kind).toBe("retry");
    expect((await run(def)).kind).toBe("retry");
    expect(await run(def)).toEqual({ kind: "failed", code: "UNEXPECTED" });
    expect(cmd()?.status).toBe("failed");
    expect(store.businessLog).toEqual([]);
    expect(logs.find((l) => l.ev === "ic.on_failure_dropped")?.f.errorClass).toBe("TypeError");
    expect(JSON.stringify(logs)).not.toContain("nope");
  });

  test("failing failure terminal past the deadline: minimal failed/EXPIRED", async () => {
    const { store, clock, run, cmd } = setup();
    store.inject({ kind: "rejectBusiness", when: (c) => c === FAIL_CHUNK, as: "rejected" });
    const { def } = makeDef(
      {
        gravar: (s) => {
          clock.t += 120_000;
          return s.fail("GRUPO_ENCERRADO");
        },
      },
      { deadlineMs: 60_000 },
      { onFailure: () => [FAIL_CHUNK] },
    );
    expect(await run(def)).toEqual({ kind: "failed", code: "EXPIRED" });
    expect(cmd()?.status).toBe("failed");
    expect(store.businessLog).toEqual([]);
  });
});

describe("terminal messages (R14/R15)", () => {
  test("EXPIRED writes its own message, or the declaration's expiredMessage", async () => {
    const a = setup(row({ deadlineAt: NOW - 1, status: "running" }));
    await a.run(makeDef().def);
    expect(a.cmd()).toMatchObject({ errorCode: "EXPIRED", error: DEFAULT_EXPIRED_MESSAGE });
    expect(DEFAULT_EXPIRED_MESSAGE).toMatch(/clock/);
    const b = setup(row({ deadlineAt: NOW - 1, status: "running" }));
    await b.run(makeDef({}, { expiredMessage: "Expirou." }).def);
    expect(b.cmd()).toMatchObject({ errorCode: "EXPIRED", error: "Expirou." });
  });

  test("the cancelled projection clears a stale errorCode/error", async () => {
    const { run, cmd } = setup(row({ cancelRequested: true, status: "running", errorCode: "UNEXPECTED", error: "old" } as any));
    expect(await run(makeDef().def)).toEqual({ kind: "cancelled" });
    expect(cmd()).toMatchObject({ status: "cancelled", errorCode: null, error: null });
  });
});

