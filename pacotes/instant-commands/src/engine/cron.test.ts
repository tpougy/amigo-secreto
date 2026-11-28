import { describe, expect, test } from "bun:test";
import { latestDue, nextRun } from "./cron";
import type { Timers } from "./executor";
import type { CronDef } from "./handler-def";
import { cronRunId } from "./ids";
import { MemoryStore } from "./memory-store";
import { resolveRetry } from "./retry";
import { Scheduler, type WorkerOptions } from "./scheduler";
import { StoreExistsError, StoreMissingError, type CronRunRow } from "./store";

const MIN = 60_000;
const HOUR = 3_600_000;
/** 2026-11-28 10:30:00 UTC. */
const T0 = Date.UTC(2026, 10, 28, 10, 30);

const macro = () => new Promise<void>((r) => setImmediate(r));

class FakeClock implements Timers {
  t = T0;
  private seq = 0;
  private pending = new Map<number, { at: number; fn: () => void }>();
  now = () => this.t;
  set(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.pending.set(id, { at: this.t + Math.max(0, ms), fn });
    return id;
  }
  clear(h: unknown): void {
    this.pending.delete(h as number);
  }
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.pending) if (e[1].at <= target && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.pending.delete(next[0]);
      this.t = next[1].at;
      next[1].fn();
      for (let i = 0; i < 5; i++) await macro();
    }
    this.t = target;
    for (let i = 0; i < 5; i++) await macro();
  }
  /** Jump without firing timers (the worker was down). */
  jump(ms: number): void {
    this.t += ms;
  }
}

function makeCron(over: Partial<CronDef> = {}): CronDef {
  return {
    name: "limpar",
    schedule: "0 * * * *",
    retry: resolveRetry({ maximumAttempts: 3, initialInterval: "1s", maximumInterval: "10s" }),
    steps: {},
    run: async () => ({ ok: true }),
    ...over,
  };
}

function boot(crons: CronDef[], shared: { store: MemoryStore; clock: FakeClock }, opts: WorkerOptions = {}) {
  const logs: { ev: string; f: Record<string, unknown> }[] = [];
  const s = new Scheduler({
    store: shared.store,
    defs: new Map(),
    crons,
    db: {},
    opts: { timers: shared.clock, now: shared.clock.now, log: (ev, f) => logs.push({ ev, f }), ...opts },
  });
  return { s, logs };
}

function world() {
  const clock = new FakeClock();
  const store = new MemoryStore({ now: clock.now });
  return { clock, store };
}

const runs = (store: MemoryStore) => [...store.cronRuns.values()].sort((a, b) => a.scheduledFor - b.scheduledFor);

describe("nextRun", () => {
  test("04:00 in America/Sao_Paulo is 07:00 UTC", () => {
    expect(nextRun("0 4 * * *", "America/Sao_Paulo", Date.UTC(2026, 10, 28, 6, 0))).toBe(Date.UTC(2026, 10, 28, 7, 0));
  });

  test("strictly after `after`; UTC when no timezone", () => {
    expect(nextRun("0 * * * *", undefined, Date.UTC(2026, 10, 28, 7, 0))).toBe(Date.UTC(2026, 10, 28, 8, 0));
  });

  test("latestDue picks the most recent slot <= now", () => {
    const from = Date.UTC(2026, 10, 28, 11, 0);
    expect(latestDue("0 * * * *", undefined, from, from + 3 * HOUR + 5 * MIN)).toBe(from + 3 * HOUR);
    expect(latestDue("0 * * * *", undefined, from, from)).toBe(from);
    // A minutely cron down for 40 days still resolves to the last minute.
    expect(latestDue("* * * * *", undefined, from, from + 40 * 24 * HOUR + 30_000)).toBe(from + 40 * 24 * HOUR);
  });
});

describe("MemoryStore: cron runs", () => {
  const row = (id: string): CronRunRow => ({
    id,
    key: id,
    name: "limpar",
    scheduledFor: T0,
    status: "pending",
    availableAt: T0,
    attempts: 0,
    errorCode: null,
    createdAt: T0,
    finishedAt: null,
  });

  test("createCronRun refuses an existing id; all-or-nothing", async () => {
    const store = new MemoryStore();
    await store.transact([{ op: "createCronRun", row: row("a") }]);
    await expect(
      store.transact([
        { op: "createCronRun", row: row("b") },
        { op: "createCronRun", row: row("a") },
      ]),
    ).rejects.toBeInstanceOf(StoreExistsError);
    expect([...store.cronRuns.keys()]).toEqual(["a"]);
  });

  test("updateCronRun is upsert:false", async () => {
    const store = new MemoryStore();
    await expect(store.transact([{ op: "updateCronRun", id: "x", data: { status: "running" } }])).rejects.toBeInstanceOf(
      StoreMissingError,
    );
    expect(store.cronRuns.size).toBe(0);
    await store.transact([{ op: "createCronRun", row: row("a") }]);
    await store.transact([{ op: "updateCronRun", id: "a", data: { status: "running", attempts: 2 } }]);
    expect(store.cronRuns.get("a")).toMatchObject({ status: "running", attempts: 2, name: "limpar" });
  });
});

describe("Scheduler: crons", () => {
  test("start writes the schedule; the run fires at nextRunAt and ends done with a $end step", async () => {
    const w = world();
    const { s, logs } = boot([makeCron()], w);
    await s.start();
    const sched = w.store.schedules.get("limpar")!;
    expect(sched).toMatchObject({ schedule: "0 * * * *", timezone: null, nextRunAt: T0 + 30 * MIN, lastRunAt: null });
    expect(w.store.cronRuns.size).toBe(0);
    await w.clock.advance(30 * MIN - 1);
    expect(w.store.cronRuns.size).toBe(0);
    await w.clock.advance(1);
    await s.idle();
    const [r] = runs(w.store);
    expect(r).toMatchObject({ id: cronRunId("limpar", T0 + 30 * MIN), status: "done", errorCode: null });
    expect(r!.finishedAt).toBe(T0 + 30 * MIN);
    expect(w.store.schedules.get("limpar")).toMatchObject({ nextRunAt: T0 + 90 * MIN, lastRunAt: T0 + 30 * MIN });
    expect([...w.store.steps.values()].some((st) => st.runKey === r!.id && st.name === "$end")).toBe(true);
    expect(logs.some((l) => l.ev === "ic.cron.done" && l.f.run === r!.id)).toBe(true);
    await s.stop();
  });

  test("restarting the Scheduler twice in the same minute does not duplicate the run", async () => {
    const w = world();
    const cron = makeCron({ runOnStart: true });
    for (let i = 0; i < 3; i++) {
      const { s } = boot([cron], w);
      await s.start();
      await s.idle();
      await s.stop();
      w.clock.jump(10_000);
    }
    expect(runs(w.store).map((r) => [r.scheduledFor, r.status])).toEqual([[T0, "done"]]);
  });

  test("a stale nextRunAt on restart (schedule write lost) reuses the same run id", async () => {
    const w = world();
    const due = T0 - 30 * MIN;
    w.store.schedules.set("limpar", { name: "limpar", schedule: "0 * * * *", timezone: null, nextRunAt: due, lastRunAt: null });
    const a = boot([makeCron()], w);
    await a.s.start();
    await a.s.idle();
    await a.s.stop();
    // Pretend the schedule update never landed.
    w.store.schedules.get("limpar")!.nextRunAt = due;
    w.clock.jump(5_000);
    const b = boot([makeCron()], w);
    await b.s.start();
    await b.s.idle();
    await b.s.stop();
    expect(runs(w.store).map((r) => r.id)).toEqual([cronRunId("limpar", due)]);
  });

  test("down for three hours with an hourly cron: a single run on return", async () => {
    const w = world();
    let count = 0;
    const cron = makeCron({ run: async () => ++count });
    const a = boot([cron], w);
    await a.s.start();
    await a.s.stop();
    expect(w.store.schedules.get("limpar")!.nextRunAt).toBe(T0 + 30 * MIN);
    w.clock.jump(3 * HOUR + 5 * MIN); // 13:35, missed 11:00, 12:00, 13:00
    const b = boot([cron], w);
    await b.s.start();
    await b.s.idle();
    expect(runs(w.store).map((r) => [r.scheduledFor, r.status])).toEqual([[Date.UTC(2026, 10, 28, 13, 0), "done"]]);
    expect(count).toBe(1);
    expect(w.store.schedules.get("limpar")!.nextRunAt).toBe(Date.UTC(2026, 10, 28, 14, 0));
    await b.s.stop();
  });

  test("runOnStart runs once per boot", async () => {
    const w = world();
    let count = 0;
    const cron = makeCron({ schedule: "0 4 * * *", runOnStart: true, run: async () => ++count });
    const a = boot([cron], w);
    await a.s.start();
    await a.s.idle();
    await w.clock.advance(2 * HOUR); // nothing else due in this boot
    await a.s.idle();
    expect(count).toBe(1);
    await a.s.stop();
    w.clock.jump(5 * MIN + 17_000);
    const b = boot([cron], w);
    await b.s.start();
    await b.s.idle();
    expect(count).toBe(2);
    // scheduledFor is the boot time rounded down to the minute.
    expect(runs(w.store).map((r) => r.scheduledFor)).toEqual([T0, T0 + 2 * HOUR + 5 * MIN]);
    await b.s.stop();
  });

  test("a throwing cron ends failed after its attempts; the next slot runs normally", async () => {
    const w = world();
    let fail = true;
    let calls = 0;
    const cron = makeCron({
      steps: {
        work: async () => {
          calls++;
          if (fail) throw new Error("boom");
          return "ok";
        },
      },
      run: async (ctx) => ctx.steps.work(),
    });
    const { s, logs } = boot([cron], w);
    await s.start();
    await w.clock.advance(30 * MIN); // 11:00
    await s.idle();
    await w.clock.advance(1_000); // retry 1 after 1 s
    await s.idle();
    await w.clock.advance(2_000); // retry 2 after 2 s -> third attempt exhausts
    await s.idle();
    const first = w.store.cronRuns.get(cronRunId("limpar", T0 + 30 * MIN))!;
    expect(first).toMatchObject({ status: "failed", errorCode: "UNEXPECTED", attempts: 2 });
    expect(first.finishedAt).toBe(T0 + 30 * MIN + 3_000);
    expect(calls).toBe(3);
    expect(logs.some((l) => l.ev === "ic.cron.failed" && l.f.code === "UNEXPECTED")).toBe(true);

    fail = false;
    await w.clock.advance(HOUR - 3_000); // 12:00
    await s.idle();
    const second = w.store.cronRuns.get(cronRunId("limpar", T0 + 90 * MIN))!;
    expect(second).toMatchObject({ status: "done", errorCode: null, attempts: 0 });
    await s.stop();
  });

  test("a changed schedule rewrites nextRunAt; an unchanged one keeps it", async () => {
    const w = world();
    w.store.schedules.set("limpar", {
      name: "limpar",
      schedule: "0 * * * *",
      timezone: null,
      nextRunAt: T0 + 30 * MIN,
      lastRunAt: T0 - 30 * MIN,
    });
    const a = boot([makeCron({ schedule: "0 4 * * *", timezone: "America/Sao_Paulo" })], w);
    await a.s.start();
    await a.s.stop();
    expect(w.store.schedules.get("limpar")).toMatchObject({
      schedule: "0 4 * * *",
      timezone: "America/Sao_Paulo",
      nextRunAt: Date.UTC(2026, 10, 29, 7, 0),
      lastRunAt: T0 - 30 * MIN,
    });
    const b = boot([makeCron({ schedule: "0 4 * * *", timezone: "America/Sao_Paulo" })], w);
    await b.s.start();
    await b.s.stop();
    expect(w.store.schedules.get("limpar")!.nextRunAt).toBe(Date.UTC(2026, 10, 29, 7, 0));
  });

  test("a pending cron run left from a previous boot is picked up at start", async () => {
    const w = world();
    const id = cronRunId("limpar", T0 - 30 * MIN);
    w.store.seedCronRun({
      id,
      key: id,
      name: "limpar",
      scheduledFor: T0 - 30 * MIN,
      status: "running",
      availableAt: T0 - 30 * MIN,
      attempts: 1,
      errorCode: "UNEXPECTED",
      createdAt: T0 - 30 * MIN,
      finishedAt: null,
    });
    const { s } = boot([makeCron()], w);
    await s.start();
    await s.idle();
    expect(w.store.cronRuns.get(id)).toMatchObject({ status: "done", errorCode: null });
    await s.stop();
  });

  test("a transient error on the schedule write is retried at the next poll", async () => {
    const w = world();
    w.store.inject({ kind: "transient", times: 1, on: "read" });
    const { s, logs } = boot([makeCron()], w, { pollMs: 10_000 });
    await s.start();
    expect(logs.some((l) => l.ev === "ic.cron.schedule_error" && l.f.errorClass === "StoreTransientError")).toBe(true);
    await w.clock.advance(10_000);
    expect(w.store.schedules.get("limpar")?.nextRunAt).toBe(T0 + 30 * MIN);
    await s.stop();
  });
});
