// Store contract: the semantics every Store must share (MemoryStore is the reference,
// InstantStore is production). Run by memory-store.contract.test.ts and by
// testes/v2/integracao/instant-store.test.ts against the real server.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execute, type Outcome } from "./executor";
import type { HandlerDef, StepCtx } from "./handler-def";
import { runKeyFor, stepId, stepKey } from "./ids";
import { resolveRetry } from "./retry";
import {
  StoreExistsError,
  StoreMissingError,
  StoreTransientError,
  StoreUniqueError,
  type CommandRow,
  type CronRunRow,
  type EngineOp,
  type StepRow,
  type Store,
} from "./store";

export type ContractHarness = {
  store: Store;
  /** Command entity with a one-link arg `grupo` and the unique attr `uniqueAttr`. */
  entity: string;
  uniqueAttr: string;
  seed(row: CommandRow): Promise<void>;
  remove(entity: string, id: string): Promise<void>;
  cleanup(): Promise<void>;
  /** A fresh id (uuid), tracked for cleanup. Also used as lock slot / schedule name. */
  id(): string;
  /** A target for the `grupo` link. */
  newGroup(): Promise<string>;
  /** A business chunk tagged `tag`; `applied(tag)` counts how many times one was applied. */
  chunk(tag: string): unknown;
  applied(tag: string): Promise<number>;
  /** A business chunk the backend refuses as "Updating entities that don't exist". */
  missingChunk(): unknown;
  /** How long to wait for a subscription delivery. */
  waitMs: number;
};

const ERRORS = { GRUPO_ENCERRADO: "O grupo foi encerrado." };
const DEFAULT_MSG = "Não foi possível.";

async function rejects(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

async function waitFor(ms: number, pred: () => boolean): Promise<void> {
  const until = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > until) throw new Error("condition not reached in time");
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Wraps a store so the first matching transact applies, then reports a lost response. */
function loseResponse(store: Store, when: (ops: EngineOp[]) => boolean): Store {
  let fired = false;
  return new Proxy(store, {
    get(target, prop) {
      if (prop === "transact") {
        return async (ops: EngineOp[]) => {
          if (!fired && when(ops)) {
            fired = true;
            await target.transact(ops);
            throw new StoreTransientError("contract: response lost after apply");
          }
          return target.transact(ops);
        };
      }
      const v = (target as any)[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

export function describeStoreContract(name: string, make: () => Promise<ContractHarness>, timeoutMs = 5_000): void {
  describe(`Store contract: ${name}`, () => {
    let h: ContractHarness;
    let E: string;

    beforeEach(async () => {
      h = await make();
      E = h.entity;
    }, timeoutMs);
    afterEach(async () => {
      await h.cleanup();
    }, timeoutMs * 4);

    const cmd = (over: Partial<CommandRow> = {}): CommandRow => ({
      id: h.id(),
      entity: E,
      status: "pending",
      createdAt: Date.now(),
      attempts: 0,
      args: {},
      ...over,
    });
    /** A step row with consistent id/key (`stepId`/`stepKey` of its runKey and name). */
    const step = (over: Partial<Omit<StepRow, "id" | "key">> = {}): StepRow => {
      const base = { runKey: h.id(), owner: "o", name: "s", output: { n: 1 } as unknown, createdAt: Date.now(), ...over };
      return { ...base, id: stepId(base.runKey, base.name), key: stepKey(base.runKey, base.name) };
    };
    const fenced = (e: unknown) => e instanceof StoreExistsError || e instanceof StoreUniqueError;
    const t = (title: string, fn: () => Promise<void>) => test(title, fn, timeoutMs * 4);

    // ---- refusals (all-or-nothing) ---------------------------------------

    t("createStep with a taken key (same id): Exists or Unique, and nothing else applied", async () => {
      const c = cmd();
      await h.seed(c);
      const s = step();
      await h.store.transact([{ op: "createStep", row: s }]);
      const e = await rejects(
        h.store.transact([
          { op: "updateCommand", entity: E, id: c.id, data: { status: "running" } },
          { op: "business", chunk: h.chunk("dup-step") },
          { op: "createStep", row: { ...s, output: { n: 2 } } },
        ]),
      );
      expect(fenced(e)).toBe(true);
      expect((await h.store.loadCommand(E, c.id))!.status).toBe("pending");
      expect(await h.applied("dup-step")).toBe(0);
      expect((await h.store.getStep(s.key))!.output).toEqual({ n: 1 });
    });

    t("createStep with a taken key under another id: StoreUniqueError, nothing else applied", async () => {
      const s = step();
      await h.store.transact([{ op: "createStep", row: s }]);
      const e = await rejects(
        h.store.transact([
          { op: "business", chunk: h.chunk("dup-key") },
          { op: "createStep", row: { ...s, id: h.id(), output: { n: 2 } } },
        ]),
      );
      expect(e).toBeInstanceOf(StoreUniqueError);
      expect(await h.applied("dup-key")).toBe(0);
      expect((await h.store.getStep(s.key))!.output).toEqual({ n: 1 });
    });

    t("two concurrent createStep transacts with the same key: exactly one business op applied", async () => {
      for (let i = 0; i < 3; i++) {
        const s = step({ name: `race${i}` });
        const tag = `race-${i}`;
        const tx = () => h.store.transact([{ op: "business", chunk: h.chunk(tag) }, { op: "createStep", row: s }]);
        const res = await Promise.allSettled([tx(), tx()]);
        expect(res.filter((r) => r.status === "fulfilled").length).toBe(1);
        const lost = res.find((r) => r.status === "rejected") as PromiseRejectedResult;
        expect(fenced(lost.reason)).toBe(true);
        expect(await h.applied(tag)).toBe(1);
        expect((await h.store.listSteps(s.runKey)).length).toBe(1);
      }
    });

    t("updateCommand on a missing or deleted command: StoreMissingError, not recreated", async () => {
      const ghost = h.id();
      const op = (id: string): EngineOp => ({ op: "updateCommand", entity: E, id, data: { status: "done" } });
      expect(await rejects(h.store.transact([op(ghost)]))).toBeInstanceOf(StoreMissingError);
      const c = cmd();
      await h.seed(c);
      await h.remove(E, c.id);
      expect(await rejects(h.store.transact([op(c.id)]))).toBeInstanceOf(StoreMissingError);
      expect(await h.store.loadCommand(E, c.id)).toBeNull();
      expect(await h.store.loadCommand(E, ghost)).toBeNull();
    });

    t("updateCommand repeating the current value is accepted", async () => {
      const c = cmd({ attempts: 2 });
      await h.seed(c);
      await h.store.transact([{ op: "updateCommand", entity: E, id: c.id, data: { attempts: 2 } }]);
      expect((await h.store.loadCommand(E, c.id))!.attempts).toBe(2);
    });

    t("createCommand: link args and runAt round-trip; an existing id is StoreExistsError", async () => {
      const g = await h.newGroup();
      const id = h.id();
      const now = Date.now();
      await h.store.transact([
        {
          op: "createCommand",
          entity: E,
          id,
          data: { grupo: g, rodada: 2, status: "scheduled", runAt: now + 5, createdAt: now, attempts: 0 },
        },
      ]);
      const r = (await h.store.loadCommand(E, id))!;
      expect(r).toMatchObject({ id, entity: E, status: "scheduled", runAt: now + 5, createdAt: now, attempts: 0 });
      expect(r.args).toEqual({ grupo: g, rodada: 2 });
      const e = await rejects(
        h.store.transact([
          { op: "business", chunk: h.chunk("dup-cmd") },
          { op: "createCommand", entity: E, id, data: { status: "scheduled", createdAt: now, attempts: 0 } },
        ]),
      );
      expect(e).toBeInstanceOf(StoreExistsError);
      expect(await h.applied("dup-cmd")).toBe(0);
    });

    t("unique: duplicate value on create or update is StoreUniqueError and aborts everything", async () => {
      const k = `u-${h.id()}`;
      const a = cmd({ uniqueValue: k });
      await h.seed(a);
      expect((await h.store.loadCommand(E, a.id))!.uniqueValue).toBe(k);
      const n = h.id();
      const e = await rejects(
        h.store.transact([
          { op: "business", chunk: h.chunk("dup-unique") },
          { op: "createCommand", entity: E, id: n, data: { uniqueValue: k, status: "scheduled", createdAt: 1, attempts: 0 } },
        ]),
      );
      expect(e).toBeInstanceOf(StoreUniqueError);
      expect(await h.applied("dup-unique")).toBe(0);
      expect(await h.store.loadCommand(E, n)).toBeNull();

      const b = cmd({ uniqueValue: `v-${h.id()}` });
      await h.seed(b);
      const e2 = await rejects(h.store.transact([{ op: "updateCommand", entity: E, id: b.id, data: { uniqueValue: k } }]));
      expect(e2).toBeInstanceOf(StoreUniqueError);
      // a row may keep its own value; writing the configured attr directly releases it
      await h.store.transact([{ op: "updateCommand", entity: E, id: a.id, data: { uniqueValue: k, attempts: 1 } }]);
      await h.store.transact([{ op: "updateCommand", entity: E, id: a.id, data: { [h.uniqueAttr]: `${k}:erro` } }]);
      expect((await h.store.loadCommand(E, a.id))!.uniqueValue).toBe(`${k}:erro`);
      await h.store.transact([{ op: "updateCommand", entity: E, id: b.id, data: { uniqueValue: k } }]);
      expect((await h.store.loadCommand(E, b.id))!.uniqueValue).toBe(k);
    });

    t("business chunks apply together with engine ops", async () => {
      const c = cmd();
      await h.seed(c);
      const s = step({ output: null });
      await h.store.transact([
        { op: "business", chunk: h.chunk("biz") },
        { op: "createStep", row: s },
        { op: "updateCommand", entity: E, id: c.id, data: { phase: "x", attempts: 0 } },
      ]);
      expect(await h.applied("biz")).toBe(1);
      expect((await h.store.getStep(s.key))!.output ?? null).toBeNull();
      expect((await h.store.loadCommand(E, c.id))!.phase).toBe("x");
    });

    t("a business chunk on a missing entity is StoreMissingError and aborts everything", async () => {
      const s = step();
      const e = await rejects(h.store.transact([{ op: "createStep", row: s }, { op: "business", chunk: h.missingChunk() }]));
      expect(e).toBeInstanceOf(StoreMissingError);
      expect(await h.store.getStep(s.key)).toBeNull();
    });

    // ---- queries ----------------------------------------------------------

    t("loadCommand maps the row: engine fields, args with link ids, null clears", async () => {
      const g = await h.newGroup();
      const c = cmd({ args: { grupo: g }, status: "running", availableAt: 7, deadlineAt: 9, version: "v1", cancelRequested: true, phase: "p" });
      await h.seed(c);
      const r = (await h.store.loadCommand(E, c.id))!;
      expect(r).toMatchObject({ id: c.id, entity: E, status: "running", availableAt: 7, deadlineAt: 9, version: "v1", cancelRequested: true, phase: "p", attempts: 0, createdAt: c.createdAt });
      expect(r.args).toEqual({ grupo: g });
      await h.store.transact([{ op: "updateCommand", entity: E, id: c.id, data: { phase: null, status: "done", result: { pares: 3 } } }]);
      const r2 = (await h.store.loadCommand(E, c.id))! as CommandRow & Record<string, unknown>;
      expect(r2.phase ?? null).toBeNull();
      expect(r2.result).toEqual({ pares: 3 });
      expect(await h.store.loadCommand(E, h.id())).toBeNull();
    });

    t("listDue: scheduled|running with (runAt ?? availableAt) <= until, ascending, limited", async () => {
      const a = cmd({ status: "scheduled", runAt: 30 });
      const b = cmd({ status: "running", availableAt: 10 });
      const c = cmd({ status: "scheduled", runAt: 20, availableAt: 99 });
      const d = cmd({ status: "scheduled", runAt: 500 });
      const e = cmd({ status: "pending", runAt: 1 });
      const f = cmd({ status: "running", runAt: 200, availableAt: 5 });
      for (const r of [a, b, c, d, e, f]) await h.seed(r);
      const mine = new Set([a, b, c, d, e, f].map((r) => r.id));
      const rows = (await h.store.listDue(E, 100, 50)).filter((r) => mine.has(r.id));
      expect(rows.map((r) => r.id)).toEqual([b.id, c.id, a.id]);
      expect((await h.store.listDue(E, 100, 2)).map((r) => r.id)).toEqual([b.id, c.id]);
    });

    t("listByStatus", async () => {
      const a = cmd();
      const b = cmd({ status: "done" });
      const c = cmd({ status: "running" });
      for (const r of [a, b, c]) await h.seed(r);
      const ids = (rows: CommandRow[]) => rows.map((r) => r.id).filter((id) => [a.id, b.id, c.id].includes(id)).sort();
      expect(ids(await h.store.listByStatus(E, ["pending"], 100))).toEqual([a.id]);
      expect(ids(await h.store.listByStatus(E, ["pending", "running"], 100))).toEqual([a.id, c.id].sort());
    });

    t("listSteps by runKey and getStep (with outcome)", async () => {
      const rk = h.id();
      const s1 = step({ runKey: rk, name: "a" });
      const s2 = step({ runKey: rk, name: "$end", output: null, outcome: { status: "failed", errorCode: "X" } });
      const s3 = step();
      await h.store.transact([s1, s2, s3].map((row) => ({ op: "createStep" as const, row })));
      const got = await h.store.listSteps(rk);
      expect(got.map((s) => s.id).sort()).toEqual([s1.id, s2.id].sort());
      const end = (await h.store.getStep(s2.key))!;
      expect(end).toMatchObject({ id: s2.id, key: s2.key, runKey: rk, owner: "o", name: "$end", createdAt: s2.createdAt });
      expect(end.outcome).toEqual({ status: "failed", errorCode: "X" });
      expect(await h.store.getStep(stepKey(rk, "nope"))).toBeNull();
    });

    t("subscribePending: delivers current pending rows, then on enter and leave", async () => {
      const g = await h.newGroup();
      const a = cmd({ args: { grupo: g } });
      await h.seed(a);
      const deliveries: CommandRow[][] = [];
      const off = h.store.subscribePending(E, (rows) => deliveries.push(rows));
      try {
        const last = () => deliveries.at(-1)?.map((r) => r.id) ?? [];
        await waitFor(h.waitMs, () => last().includes(a.id));
        expect(deliveries.at(-1)!.find((r) => r.id === a.id)!.args).toEqual({ grupo: g });
        const b = cmd();
        await h.seed(b);
        await waitFor(h.waitMs, () => last().includes(b.id));
        await h.store.transact([{ op: "updateCommand", entity: E, id: a.id, data: { status: "running" } }]);
        await waitFor(h.waitMs, () => !last().includes(a.id) && last().includes(b.id));
      } finally {
        off();
      }
      const n = deliveries.length;
      await h.seed(cmd());
      await new Promise((r) => setTimeout(r, Math.min(h.waitMs, 500)));
      expect(deliveries.length).toBe(n);
    });

    // ---- crons ------------------------------------------------------------

    t("schedules: get missing, put, put again (upsert)", async () => {
      const name = h.id();
      expect(await h.store.getSchedule(name)).toBeNull();
      const row = { name, schedule: "* * * * *", timezone: null, nextRunAt: 1, lastRunAt: null };
      await h.store.putSchedule(row);
      expect(await h.store.getSchedule(name)).toEqual(row);
      const next = { ...row, timezone: "America/Sao_Paulo", nextRunAt: 2, lastRunAt: 1 };
      await h.store.putSchedule(next);
      expect(await h.store.getSchedule(name)).toEqual(next);
      await h.store.putSchedule(row);
      expect(await h.store.getSchedule(name)).toEqual(row);
    });

    t("cron runs: create, dedupe, update without upsert, load, listDueCronRuns", async () => {
      const run = (over: Partial<Omit<CronRunRow, "id" | "key">>): CronRunRow => {
        const id = h.id();
        return {
          id,
          key: id,
          name: "c",
          scheduledFor: 1,
          status: "pending",
          availableAt: 10,
          attempts: 0,
          errorCode: null,
          createdAt: 1,
          finishedAt: null,
          ...over,
        };
      };
      const a = run({ availableAt: 30 });
      const b = run({ status: "running", availableAt: 10 });
      const c = run({ status: "done", availableAt: 1 });
      const d = run({ availableAt: 500 });
      await h.store.transact([a, b, c, d].map((row) => ({ op: "createCronRun" as const, row })));
      expect(await h.store.loadCronRun(a.id)).toEqual(a);
      expect(await h.store.loadCronRun(h.id())).toBeNull();
      expect(fenced(await rejects(h.store.transact([{ op: "createCronRun", row: { ...a, attempts: 9 } }])))).toBe(true);
      expect((await h.store.loadCronRun(a.id))!.attempts).toBe(0);
      const mine = new Set([a, b, c, d].map((r) => r.id));
      expect((await h.store.listDueCronRuns(100, 50)).filter((r) => mine.has(r.id)).map((r) => r.id)).toEqual([b.id, a.id]);
      expect((await h.store.listDueCronRuns(100, 1)).map((r) => r.id)).toEqual([b.id]);
      await h.store.transact([{ op: "updateCronRun", id: a.id, data: { status: "failed", errorCode: "E", finishedAt: 5 } }]);
      expect(await h.store.loadCronRun(a.id)).toEqual({ ...a, status: "failed", errorCode: "E", finishedAt: 5 });
      const ghost = h.id();
      expect(await rejects(h.store.transact([{ op: "updateCronRun", id: ghost, data: { status: "done" } }]))).toBeInstanceOf(StoreMissingError);
      expect(await h.store.loadCronRun(ghost)).toBeNull();
    });

    // ---- lock -------------------------------------------------------------

    t("lock: create once, heartbeat, read, release; a late heartbeat does not recreate it", async () => {
      const slot = h.id();
      expect(await h.store.readLock(slot)).toBeNull();
      expect(await h.store.tryCreateLock(slot, 1)).toBe(true);
      expect(await h.store.tryCreateLock(slot, 2)).toBe(false);
      expect(await h.store.readLock(slot)).toEqual({ heartbeatAt: 1 });
      await h.store.heartbeatLock(slot, 9);
      expect(await h.store.readLock(slot)).toEqual({ heartbeatAt: 9 });
      await h.store.releaseLock(slot);
      expect(await h.store.readLock(slot)).toBeNull();
      expect(await rejects(h.store.heartbeatLock(slot, 10))).toBeInstanceOf(StoreMissingError);
      expect(await h.store.readLock(slot)).toBeNull();
      expect(await h.store.tryCreateLock(slot, 3)).toBe(true);
      expect(await h.store.readLock(slot)).toEqual({ heartbeatAt: 3 });
      await h.store.releaseLock(slot);
    });

    t("lock: two concurrent tryCreateLock on the same slot, exactly one wins (several rounds)", async () => {
      for (let i = 0; i < 5; i++) {
        const slot = h.id();
        const got = await Promise.all([h.store.tryCreateLock(slot, 1), h.store.tryCreateLock(slot, 2)]);
        expect(got.filter(Boolean).length).toBe(1);
        // a stale-lock takeover race: both release, then both create
        await Promise.all([h.store.releaseLock(slot), h.store.releaseLock(slot)]);
        const again = await Promise.all([h.store.tryCreateLock(slot, 3), h.store.tryCreateLock(slot, 4)]);
        expect(again.filter(Boolean).length).toBe(1);
        await h.store.releaseLock(slot);
        expect(await h.store.readLock(slot)).toBeNull();
      }
    });

    // ---- executor over the store -------------------------------------------

    type Hooks = { carregar?: (s: StepCtx) => unknown; gravar?: (s: StepCtx, carga: any) => unknown };
    function def(tag: string, hooks: Hooks = {}, uniqueAttr?: string): HandlerDef {
      return {
        command: { name: "pedido", entity: E, errors: ERRORS, defaultErrorMessage: DEFAULT_MSG, deadlineMs: 600_000, uniqueAttr },
        retry: resolveRetry({ maximumAttempts: 3 }),
        steps: {
          carregar: async (s: StepCtx) => (hooks.carregar ? hooks.carregar(s) : { n: 3 }),
          gravar: (s: StepCtx, carga: any) => (hooks.gravar ? hooks.gravar(s, carga) : s.done([h.chunk(tag)], { pares: carga.n })),
        },
        async run(ctx) {
          const carga = await ctx.steps.carregar!();
          return ctx.steps.gravar!(carga);
        },
      };
    }
    const run = (d: HandlerDef, row: CommandRow, store: Store = h.store): Promise<Outcome> =>
      execute({ store, def: d, row, db: {}, now: Date.now, log: () => {}, timers: { set: () => 0, clear: () => {} } });
    const stepNames = async (row: CommandRow) =>
      (await h.store.listSteps(runKeyFor(E, row.id, row.createdAt))).map((s) => s.name).sort();

    t("executor happy path: done, chunk once, steps carregar/gravar/$end", async () => {
      const g = await h.newGroup();
      const row = cmd({ args: { grupo: g } });
      await h.seed(row);
      expect(await run(def("happy"), row)).toEqual({ kind: "done", result: { pares: 3 } });
      const r = (await h.store.loadCommand(E, row.id))! as CommandRow & Record<string, unknown>;
      expect(r).toMatchObject({ status: "done", result: { pares: 3 } });
      expect(typeof r.finishedAt).toBe("number");
      expect(await h.applied("happy")).toBe(1);
      expect(await stepNames(row)).toEqual(["$end", "carregar", "gravar"]);
      const end = await h.store.getStep(stepKey(runKeyFor(E, row.id, row.createdAt), "$end"));
      expect(end!.outcome).toEqual({ status: "done", result: { pares: 3 } });
    });

    t("executor loseResponse on the done write: done, chunk applied once", async () => {
      const row = cmd();
      await h.seed(row);
      const lossy = loseResponse(h.store, (ops) => ops.some((o) => o.op === "createStep" && o.row.name === "$end"));
      expect(await run(def("lose"), row, lossy)).toEqual({ kind: "done", result: { pares: 3 } });
      expect(await h.applied("lose")).toBe(1);
      expect((await h.store.loadCommand(E, row.id))!.status).toBe("done");
    });

    t("two executors on the same command: same outcome, chunk applied once", async () => {
      const row = cmd();
      await h.seed(row);
      const d = def("twice");
      const [a, b] = await Promise.all([run(d, row), run(d, row)]);
      expect(a).toEqual({ kind: "done", result: { pares: 3 } });
      expect(b).toEqual(a);
      expect(await h.applied("twice")).toBe(1);
      expect((await h.store.loadCommand(E, row.id))!.status).toBe("done");
    });

    t("command deleted mid-run: gone, nothing written", async () => {
      const row = cmd();
      await h.seed(row);
      const d = def("deleted", {
        carregar: async () => {
          await h.remove(E, row.id);
          return { n: 3 };
        },
      });
      expect(await run(d, row)).toEqual({ kind: "gone" });
      expect(await h.applied("deleted")).toBe(0);
      expect(await h.store.loadCommand(E, row.id)).toBeNull();
      expect(await stepNames(row)).toEqual(["carregar"]);
    });

    t("fail with unique: failed, unique released, the key can be requested again", async () => {
      const k = `k-${h.id()}`;
      const row = cmd({ uniqueValue: k });
      await h.seed(row);
      const d = def("fail", { gravar: (s) => s.fail("GRUPO_ENCERRADO") }, h.uniqueAttr);
      expect(await run(d, row)).toEqual({ kind: "failed", code: "GRUPO_ENCERRADO" });
      const r = (await h.store.loadCommand(E, row.id))! as CommandRow & Record<string, unknown>;
      expect(r).toMatchObject({ status: "failed", errorCode: "GRUPO_ENCERRADO", error: ERRORS.GRUPO_ENCERRADO, uniqueValue: `${k}:erro:${row.id}` });
      expect(await h.applied("fail")).toBe(0);
      const again = h.id();
      await h.store.transact([
        { op: "createCommand", entity: E, id: again, data: { uniqueValue: k, status: "pending", createdAt: Date.now(), attempts: 0 } },
      ]);
      expect((await h.store.loadCommand(E, again))!.uniqueValue).toBe(k);
    });
  });
}
