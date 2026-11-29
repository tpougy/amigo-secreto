import { describe, expect, test } from "bun:test";
import { execute, type ExecuteOptions, type Outcome } from "./executor";
import type { HandlerDef, StepCtx } from "./handler-def";
import { runKeyFor, stepId, stepKey } from "./ids";
import { MemoryStore } from "./memory-store";
import { resolveRetry } from "./retry";
import type { CommandRow, EngineOp, StepRow } from "./store";

const ENTITY = "sorteios";
const NOW = 1_000_000;
const CHUNK = { chunk: "pares" };

const row = (over: Partial<CommandRow> = {}): CommandRow => ({
  id: "c1",
  entity: ENTITY,
  status: "pending",
  createdAt: 500,
  attempts: 0,
  args: { grupo: "g1" },
  ...over,
});
const RK = runKeyFor(ENTITY, "c1", 500);

type Hooks = {
  carregar?: (s: StepCtx, grupo: string) => unknown;
  gravar?: (s: StepCtx, carga: any) => unknown;
};

function makeDef(h: Hooks = {}) {
  const calls = { carregar: 0, gravar: 0, run: 0 };
  const def: HandlerDef = {
    command: { name: "sorteio", entity: ENTITY, errors: { GRUPO_INEXISTENTE: "Grupo não existe" }, defaultErrorMessage: "Falhou", deadlineMs: 60_000 },
    retry: resolveRetry(),
    steps: {
      carregar: (s: StepCtx, grupo: string) => {
        calls.carregar++;
        return h.carregar ? h.carregar(s, grupo) : { grupo, n: 3 };
      },
      gravar: (s: StepCtx, carga: any) => {
        calls.gravar++;
        return h.gravar ? h.gravar(s, carga) : s.done([CHUNK], { pares: carga.n });
      },
    },
    async run(ctx, args) {
      calls.run++;
      const carga = await ctx.steps.carregar!(args.grupo);
      ctx.progress("sorteando");
      return ctx.steps.gravar!(carga);
    },
  };
  return { def, calls };
}

function setup(seed: CommandRow | null = row()) {
  const store = new MemoryStore({ now: () => NOW });
  if (seed) store.seedCommand(seed);
  const logs: { ev: string; f: Record<string, unknown> }[] = [];
  const run = (def: HandlerDef, extra: Partial<ExecuteOptions> = {}): Promise<Outcome> =>
    execute({
      store,
      def,
      row: row(),
      db: {},
      now: () => NOW,
      log: (ev, f) => logs.push({ ev, f }),
      ...extra,
    });
  const cmd = () => store.commands.get(`${ENTITY}:c1`);
  const stepNames = () => [...store.steps.values()].map((s) => s.name).sort();
  return { store, logs, run, cmd, stepNames };
}

describe("execute: happy path and exactly-once", () => {
  test("happy path: one business chunk, row done, steps carregar, gravar, $end", async () => {
    const { store, run, cmd, stepNames } = setup();
    const { def } = makeDef();
    const out = await run(def);
    expect(out).toEqual({ kind: "done", result: { pares: 3 } });
    expect(store.businessLog).toEqual([CHUNK]);
    expect(cmd()?.status).toBe("done");
    expect((cmd() as any).result).toEqual({ pares: 3 });
    expect((cmd() as any).finishedAt).toBe(NOW);
    expect(cmd()?.deadlineAt).toBe(NOW + 60_000);
    expect(stepNames()).toEqual(["$end", "carregar", "gravar"]);
    const end = store.steps.get(stepId(RK, "$end"))!;
    expect(end.outcome).toEqual({ status: "done", result: { pares: 3 } });
    expect(end.owner).toBe(`${ENTITY}:c1`);
  });

  test("loseResponse on gravar: terminal done, chunk applied once", async () => {
    const { store, run, cmd } = setup();
    store.inject({ kind: "loseResponse", when: (ops) => ops.some((o) => o.op === "business") });
    const out = await run(makeDef().def);
    expect(out).toEqual({ kind: "done", result: { pares: 3 } });
    expect(store.businessLog).toEqual([CHUNK]);
    expect(cmd()?.status).toBe("done");
  });

  test("two concurrent executes on the same command: chunk once, both done", async () => {
    const { store, run, cmd } = setup();
    const { def } = makeDef();
    const [a, b] = await Promise.all([run(def), run(def)]);
    expect(a).toEqual({ kind: "done", result: { pares: 3 } });
    expect(b).toEqual({ kind: "done", result: { pares: 3 } });
    expect(store.businessLog).toEqual([CHUNK]);
    expect(cmd()?.status).toBe("done");
  });

  test("command deleted before done: gone, no business, no row recreated", async () => {
    const { store, run } = setup();
    const { def } = makeDef({
      gravar: (s) => {
        store.deleteCommand(ENTITY, "c1");
        return s.done([CHUNK], { pares: 1 });
      },
    });
    expect(await run(def)).toEqual({ kind: "gone" });
    expect(store.businessLog).toEqual([]);
    expect(store.commands.size).toBe(0);
    expect(store.steps.has(stepId(RK, "$end"))).toBe(false);
  });

  test("command missing at start: gone", async () => {
    const { store, run } = setup(null);
    expect(await run(makeDef().def)).toEqual({ kind: "gone" });
    expect(store.commands.size).toBe(0);
  });

  test("command already failed before start (other handler): gone, stays failed, run never called", async () => {
    const { store, run, cmd } = setup(row({ status: "failed" }));
    const { def, calls } = makeDef();
    const writes: EngineOp[][] = [];
    const orig = store.transact.bind(store);
    store.transact = async (ops) => {
      writes.push(ops);
      return orig(ops);
    };
    expect(await run(def)).toEqual({ kind: "gone" });
    expect(cmd()?.status).toBe("failed");
    expect(calls.run).toBe(0);
    expect(writes).toEqual([]);
  });

  test("rejectBusiness missing with the command present: retry", async () => {
    const { store, run, cmd } = setup();
    store.inject({ kind: "rejectBusiness", when: (c) => c === CHUNK, as: "missing" });
    const out = await run(makeDef().def);
    expect(out.kind).toBe("retry");
    expect(store.businessLog).toEqual([]);
    expect(cmd()?.status).toBe("running");
  });

  test("replay after a crash between carregar and gravar: carregar not re-executed", async () => {
    const { store, run } = setup();
    let crash = true;
    const { def, calls } = makeDef({
      gravar: (s, carga) => {
        if (crash) throw new Error("process died");
        return s.done([CHUNK], { pares: carga.n });
      },
    });
    expect((await run(def)).kind).toBe("retry");
    crash = false;
    expect(await run(def)).toEqual({ kind: "done", result: { pares: 3 } });
    expect(calls.carregar).toBe(1);
    expect(store.businessLog).toEqual([CHUNK]);
  });

  test("(Focus 1) three crashes in a row inside gravar before transact: fourth is done, chunk once", async () => {
    const { store, run, cmd } = setup();
    let crashes = 3;
    const { def, calls } = makeDef({
      gravar: (s, carga) => {
        if (crashes > 0) {
          crashes--;
          throw new Error("crash mid gravar");
        }
        return s.done([CHUNK], { pares: carga.n });
      },
    });
    for (let i = 0; i < 3; i++) expect((await run(def)).kind).toBe("retry");
    expect(await run(def)).toEqual({ kind: "done", result: { pares: 3 } });
    expect(store.businessLog).toEqual([CHUNK]);
    expect(calls.carregar).toBe(1);
    expect(calls.gravar).toBe(4);
    expect(cmd()?.deadlineAt).toBe(NOW + 60_000);
    // retries left errorCode on the row; the done projection clears it
    expect((cmd() as any).attempts).toBe(3);
    expect((cmd() as any).errorCode).toBeNull();
    expect((cmd() as any).error).toBeNull();
  });

  test("$end already present at start: re-projects the outcome and runs nothing", async () => {
    const { store, run, cmd } = setup(row({ status: "running" }));
    const end: StepRow = {
      id: stepId(RK, "$end"),
      key: stepKey(RK, "$end"),
      runKey: RK,
      owner: `${ENTITY}:c1`,
      name: "$end",
      output: { step: "gravar" },
      createdAt: 42,
      outcome: { status: "done", result: { pares: 7 } },
    };
    store.steps.set(end.id, end);
    const { def, calls } = makeDef();
    expect(await run(def)).toEqual({ kind: "done", result: { pares: 7 } });
    expect(calls.run).toBe(0);
    expect(cmd()?.status).toBe("done");
    expect((cmd() as any).result).toEqual({ pares: 7 });
    expect((cmd() as any).finishedAt).toBe(42);
  });
});

describe("execute: step outputs", () => {
  test("(Focus 3) Date output reaches the next step as an ISO string", async () => {
    const { run } = setup();
    let received: unknown;
    const { def } = makeDef({
      carregar: () => ({ d: new Date(0) }),
      gravar: (s, carga) => {
        received = carga;
        return s.done([], null);
      },
    });
    expect((await run(def)).kind).toBe("done");
    expect(received).toEqual({ d: "1970-01-01T00:00:00.000Z" });
  });

  test("(Focus 3) BigInt output: retry UNEXPECTED, no exception text stored", async () => {
    const { store, run, logs } = setup();
    const { def } = makeDef({ carregar: () => ({ n: 1n }) });
    const out = await run(def);
    expect(out).toMatchObject({ kind: "retry", code: "UNEXPECTED" });
    const dump = JSON.stringify([[...store.commands.values()], [...store.steps.values()]]);
    expect(dump).not.toMatch(/BigInt|serializ|NonJson/i);
    expect(logs.some((l) => l.f.errorClass === "NonJsonOutputError")).toBe(true);
  });

  test("function inside output is a step error", async () => {
    const { run } = setup();
    const { def } = makeDef({ carregar: () => ({ f: () => 1 }) });
    expect(await run(def)).toMatchObject({ kind: "retry", code: "UNEXPECTED" });
  });

  test("ctx.step with an explicit name is memoized like ctx.steps", async () => {
    const { store, run } = setup();
    let n = 0;
    const def: HandlerDef = {
      ...makeDef().def,
      async run(ctx) {
        const v = await ctx.step("pontual", () => ++n);
        return ctx.step("fim", (s: StepCtx) => s.done([], { v }));
      },
    };
    let crash = true;
    const def2: HandlerDef = {
      ...def,
      async run(ctx) {
        const v = await ctx.step("pontual", () => ++n);
        if (crash) throw new Error("boom");
        return ctx.step("fim", (s: StepCtx) => s.done([], { v }));
      },
    };
    expect((await run(def2)).kind).toBe("retry");
    crash = false;
    expect(await run(def)).toEqual({ kind: "done", result: { v: 1 } });
    expect(n).toBe(1);
  });
});

describe("execute: commit", () => {
  function commitDef(store: MemoryStore, hooks: { before?: () => void } = {}) {
    let applied = 0;
    const def: HandlerDef = {
      ...makeDef().def,
      steps: {
        parte: (s: StepCtx) => {
          applied++;
          hooks.before?.();
          return s.commit([{ chunk: "parte" }], { ok: true });
        },
        fim: (s: StepCtx, o: unknown) => s.done([{ chunk: "fim" }], o),
      },
      async run(ctx) {
        const o = await ctx.steps.parte!();
        return ctx.steps.fim!(o);
      },
    };
    return { def, applied: () => applied };
  }

  test("commit applies once with the existence guard, then done", async () => {
    const { store, run } = setup();
    const writes: EngineOp[][] = [];
    const orig = store.transact.bind(store);
    store.transact = async (ops) => {
      writes.push(ops);
      return orig(ops);
    };
    const { def } = commitDef(store);
    expect(await run(def)).toEqual({ kind: "done", result: { ok: true } });
    expect(store.businessLog).toEqual([{ chunk: "parte" }, { chunk: "fim" }]);
    const commitTx = writes.find((w) => w.some((o) => o.op === "business" && (o.chunk as any).chunk === "parte"))!;
    expect(commitTx).toContainEqual({ op: "updateCommand", entity: ENTITY, id: "c1", data: { attempts: 0 } });
    expect(commitTx.some((o) => o.op === "createStep" && o.row.name === "parte")).toBe(true);
  });

  test("loseResponse on commit: continues with the stored output, chunk once", async () => {
    const { store, run } = setup();
    store.inject({
      kind: "loseResponse",
      when: (ops) => ops.some((o) => o.op === "business" && (o.chunk as any).chunk === "parte"),
    });
    const { def } = commitDef(store);
    expect(await run(def)).toEqual({ kind: "done", result: { ok: true } });
    expect(store.businessLog).toEqual([{ chunk: "parte" }, { chunk: "fim" }]);
  });

  test("command deleted before commit: gone", async () => {
    const { store, run } = setup();
    const { def } = commitDef(store, { before: () => store.deleteCommand(ENTITY, "c1") });
    expect(await run(def)).toEqual({ kind: "gone" });
    expect(store.businessLog).toEqual([]);
    expect(store.commands.size).toBe(0);
  });
});

describe("execute: fail and limits", () => {
  test("s.fail with a declared code: failed terminal without retry", async () => {
    const { store, run, cmd } = setup();
    const { def, calls } = makeDef({ carregar: (s) => s.fail("GRUPO_INEXISTENTE") });
    expect(await run(def)).toEqual({ kind: "failed", code: "GRUPO_INEXISTENTE" });
    expect(cmd()?.status).toBe("failed");
    expect((cmd() as any).errorCode).toBe("GRUPO_INEXISTENTE");
    expect(store.steps.get(stepId(RK, "$end"))?.outcome).toEqual({ status: "failed", errorCode: "GRUPO_INEXISTENTE" });
    expect(calls.gravar).toBe(0);
    expect(store.businessLog).toEqual([]);
  });

  test("s.fail with an undeclared code becomes UNEXPECTED and logs ic.unknown_error_code", async () => {
    const { run, cmd, logs } = setup();
    const { def } = makeDef({ carregar: (s) => s.fail("NOPE") });
    expect(await run(def)).toEqual({ kind: "failed", code: "UNEXPECTED" });
    expect((cmd() as any).errorCode).toBe("UNEXPECTED");
    expect(logs.some((l) => l.ev === "ic.unknown_error_code" && l.f.code === "NOPE")).toBe(true);
  });

  test("501 operations in a done: failed/UNEXPECTED without retry", async () => {
    const { store, run, cmd, logs } = setup();
    const { def } = makeDef({ gravar: (s) => s.done(Array.from({ length: 501 }, () => CHUNK), null) });
    expect(await run(def)).toEqual({ kind: "failed", code: "UNEXPECTED" });
    expect(store.businessLog).toEqual([]);
    expect(cmd()?.status).toBe("failed");
    expect(logs.some((l) => l.f.errorClass === "CommitTooLargeError")).toBe(true);
  });

  test("500 operations in a done are accepted", async () => {
    const { store, run } = setup();
    const { def } = makeDef({ gravar: (s) => s.done(Array.from({ length: 500 }, () => CHUNK), null) });
    expect((await run(def)).kind).toBe("done");
    expect(store.businessLog.length).toBe(500);
  });
});

describe("execute: progress buffer", () => {
  function fakeTimers() {
    const pending = new Map<number, () => void>();
    let seq = 0;
    return {
      pending,
      timers: {
        set: (fn: () => void, _ms: number) => {
          pending.set(++seq, fn);
          return seq;
        },
        clear: (h: unknown) => {
          pending.delete(h as number);
        },
      },
      fireAll: () => {
        const fns = [...pending.values()];
        pending.clear();
        for (const f of fns) f();
      },
    };
  }

  test("progress then done within 300 ms: a single write carrying phase null", async () => {
    const { store, run, cmd } = setup();
    const ft = fakeTimers();
    const writes: EngineOp[][] = [];
    const orig = store.transact.bind(store);
    store.transact = async (ops) => {
      writes.push(ops);
      return orig(ops);
    };
    expect((await run(makeDef().def, { timers: ft.timers })).kind).toBe("done");
    const phaseWrites = writes.filter((w) => w.some((o) => o.op === "updateCommand" && "phase" in o.data));
    expect(phaseWrites.length).toBe(1);
    const upd = phaseWrites[0]!.find((o) => o.op === "updateCommand") as Extract<EngineOp, { op: "updateCommand" }>;
    expect(upd.data.phase).toBeNull();
    expect(upd.data.status).toBe("done");
    expect(ft.pending.size).toBe(0);
    expect(cmd()?.phase).toBeNull();
  });

  test("phase alone after 300 ms without commit, then rides the next commit", async () => {
    const { store, run, cmd } = setup();
    const ft = fakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let phaseSeen: unknown;
    const base = makeDef().def;
    const def: HandlerDef = {
      ...base,
      // No deadline: the only timer is the phase buffer's (no watchdog alarm).
      command: { ...base.command, deadlineMs: undefined },
      async run(ctx) {
        ctx.progress("lendo");
        await ctx.step("lento", async () => {
          await gate;
          return 1;
        });
        ctx.progress("gravando");
        return ctx.step("fim", (s: StepCtx) => s.done([], null));
      },
    };
    const p = run(def, { timers: ft.timers });
    await Bun.sleep(0);
    expect(ft.pending.size).toBe(1);
    ft.fireAll();
    await Bun.sleep(0);
    phaseSeen = cmd()?.phase;
    expect(phaseSeen).toBe("lendo");
    release();
    expect((await p).kind).toBe("done");
    expect(cmd()?.phase).toBeNull();
    expect(ft.pending.size).toBe(0);
  });

  test("buffered phase rides the intermediate commit guard", async () => {
    const { store, run } = setup();
    const writes: EngineOp[][] = [];
    const orig = store.transact.bind(store);
    store.transact = async (ops) => {
      writes.push(ops);
      return orig(ops);
    };
    const def: HandlerDef = {
      ...makeDef().def,
      async run(ctx) {
        ctx.progress("parte1");
        await ctx.step("parte", (s: StepCtx) => s.commit([{ chunk: "p" }], null));
        return ctx.step("fim", (s: StepCtx) => s.done([], null));
      },
    };
    await run(def, { timers: fakeTimers().timers });
    const commitTx = writes.find((w) => w.some((o) => o.op === "business"))!;
    expect(commitTx).toContainEqual({ op: "updateCommand", entity: ENTITY, id: "c1", data: { attempts: 0, phase: "parte1" } });
  });
});

describe("execute: determinism check (devReplayTwice)", () => {
  test("deterministic run passes the replay without re-executing steps", async () => {
    const { run } = setup();
    const { def, calls } = makeDef();
    expect((await run(def, { devReplayTwice: true })).kind).toBe("done");
    expect(calls.carregar).toBe(1);
    expect(calls.gravar).toBe(1);
    expect(calls.run).toBe(2);
  });

  test("a new step during replay fails loud with NonDeterminismError", async () => {
    const { run, logs } = setup();
    let i = 0;
    const def: HandlerDef = {
      ...makeDef().def,
      async run(ctx) {
        await ctx.step(i++ === 0 ? "a" : "b", () => 1);
        return ctx.step("fim", (s: StepCtx) => s.done([], null));
      },
    };
    await expect(run(def, { devReplayTwice: true })).rejects.toThrow();
    expect(logs.some((l) => l.f.errorClass === "NonDeterminismError")).toBe(true);
  });
});

describe("review fixes", () => {
  test("devReplayTwice: s.fail inside a step is not flagged as non-determinism", async () => {
    const { run, logs } = setup();
    const { def } = makeDef({ carregar: (s) => s.fail("GRUPO_INEXISTENTE") });
    expect(await run(def, { devReplayTwice: true })).toEqual({ kind: "failed", code: "GRUPO_INEXISTENTE" });
    expect(logs.some((l) => l.ev === "ic.nondeterminism")).toBe(false);
  });

  test("devReplayTwice: definition error (501 ops) inside a step is not flagged as non-determinism", async () => {
    const { run, logs } = setup();
    const { def } = makeDef({ gravar: (s) => s.done(Array.from({ length: 501 }, () => CHUNK), null) });
    expect(await run(def, { devReplayTwice: true })).toEqual({ kind: "failed", code: "UNEXPECTED" });
    expect(logs.some((l) => l.ev === "ic.nondeterminism")).toBe(false);
  });

  test("a slow solo phase write never lets a newer phase land after the terminal", async () => {
    const { store, run, cmd } = setup();
    const pending = new Map<number, () => void>();
    let seq = 0;
    const timers = {
      set: (fn: () => void) => (pending.set(++seq, fn), seq),
      clear: (h: unknown) => void pending.delete(h as number),
    };
    const fireAll = () => {
      const fns = [...pending.values()];
      pending.clear();
      fns.forEach((f) => f());
    };
    let releasePhase!: () => void;
    const phaseGate = new Promise<void>((r) => (releasePhase = r));
    const writes: EngineOp[][] = [];
    const orig = store.transact.bind(store);
    store.transact = async (ops) => {
      const phaseOnly = ops.length === 1 && ops[0]!.op === "updateCommand" && Object.keys(ops[0]!.data).join() === "phase";
      if (phaseOnly && (ops[0] as any).data.phase === "p1") await phaseGate; // slower than 300 ms
      writes.push(ops);
      return orig(ops);
    };
    let releaseStep!: () => void;
    const stepGate = new Promise<void>((r) => (releaseStep = r));
    const def: HandlerDef = {
      ...makeDef().def,
      async run(ctx) {
        ctx.progress("p1");
        await ctx.step("lento", async () => (await stepGate, 1));
        ctx.progress("p2");
        return ctx.step("fim", (s: StepCtx) => s.done([], null));
      },
    };
    const p = run(def, { timers });
    await Bun.sleep(0);
    fireAll(); // p1 solo write starts and hangs
    releaseStep();
    await Bun.sleep(0); // p2 buffered (timer set), terminal waits for the p1 write
    fireAll(); // p2 timer fires while the terminal is waiting
    releasePhase();
    expect((await p).kind).toBe("done");
    await Bun.sleep(0);
    expect(cmd()?.status).toBe("done");
    expect(cmd()?.phase).toBeNull();
    expect(writes.some((w) => w.some((o) => o.op === "updateCommand" && o.data.phase === "p2"))).toBe(false);
  });

  test("a fail terminal racing a stored done re-projects done", async () => {
    const { store, run, cmd } = setup();
    const { def } = makeDef({
      carregar: (s) => {
        store.steps.set(stepId(RK, "$end"), {
          id: stepId(RK, "$end"),
          key: stepKey(RK, "$end"),
          runKey: RK,
          owner: `${ENTITY}:c1`,
          name: "$end",
          output: { step: "gravar" },
          createdAt: 77,
          outcome: { status: "done", result: { pares: 9 } },
        });
        return s.fail("GRUPO_INEXISTENTE");
      },
    });
    expect(await run(def)).toEqual({ kind: "done", result: { pares: 9 } });
    expect(cmd()?.status).toBe("done");
    expect((cmd() as any).errorCode).toBeNull();
    expect((cmd() as any).finishedAt).toBe(77);
  });

  test("getStep failing transiently after a lost response: retry writes only retry fields; the applied terminal stands", async () => {
    const { store, run, cmd } = setup();
    const { def } = makeDef();
    store.inject({ kind: "loseResponse", when: (ops) => ops.some((o) => o.op === "business") });
    const writes: EngineOp[][] = [];
    const orig = store.transact.bind(store);
    store.transact = async (ops) => {
      writes.push(ops);
      try {
        return await orig(ops);
      } catch (e) {
        if (ops.some((o) => o.op === "business")) store.inject({ kind: "transient", times: 1, on: "read" });
        throw e;
      }
    };
    expect(await run(def)).toMatchObject({ kind: "retry", code: "UNEXPECTED" });
    // After the lost terminal only the retry bookkeeping may be written, never status/phase.
    const lost = writes.findIndex((w) => w.some((o) => o.op === "business"));
    for (const w of writes.slice(lost + 1)) {
      for (const o of w) {
        expect(o.op).toBe("updateCommand");
        if (o.op === "updateCommand") expect(Object.keys(o.data).sort()).toEqual(["attempts", "availableAt", "errorCode"]);
      }
    }
    expect(store.businessLog).toEqual([CHUNK]);
    expect(cmd()?.status).toBe("done");
    // The terminal was applied: a later pick-up sees a terminal row and writes nothing.
    expect(await run(def)).toEqual({ kind: "gone" });
    expect(store.businessLog).toEqual([CHUNK]);
  });
});
