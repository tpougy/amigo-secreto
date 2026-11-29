import { describe, expect, test } from "bun:test";
import { MAX_TIMER_DELAY_MS } from "./discovery";
import type { Timers } from "./executor";
import type { HandlerDef, RunCtx } from "./handler-def";
import { runKeyFor } from "./ids";
import { acquireLock, LOCK_STALE_MS } from "./lock";
import { MemoryStore } from "./memory-store";
import { resolveRetry } from "./retry";
import { Scheduler, type WorkerOptions } from "./scheduler";
import type { CommandRow } from "./store";

const T0 = 10_000_000;
const DAY = 86_400_000;

const macro = () => new Promise<void>((r) => setImmediate(r));

/** Fake clock + timers shared by store, scheduler and lock. */
class FakeClock implements Timers {
  t = T0;
  maxDelay = 0;
  private seq = 0;
  private pending = new Map<number, { at: number; fn: () => void }>();
  now = () => this.t;
  set(fn: () => void, ms: number): unknown {
    this.maxDelay = Math.max(this.maxDelay, ms);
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
      await macro();
    }
    this.t = target;
    await macro();
  }
}

type Hooks = { run?: (ctx: RunCtx, args: Record<string, unknown>) => Promise<unknown> };

function makeDef(entity: string, o: { queueBy?: string; hooks?: Hooks; name?: string } = {}): HandlerDef {
  return {
    command: { name: o.name ?? entity, entity, errors: {}, defaultErrorMessage: "Falhou", maxQueueAgeMs: null },
    retry: resolveRetry(),
    queueBy: o.queueBy,
    steps: {},
    run: o.hooks?.run ?? (async () => ({ ok: true })),
  };
}

let nextId = 0;
function cmd(entity: string, over: Partial<CommandRow> = {}): CommandRow {
  nextId++;
  return {
    id: `c${nextId}`,
    entity,
    status: "pending",
    createdAt: T0 - 1000 + nextId,
    attempts: 0,
    args: {},
    ...over,
  };
}

function setup(defs: HandlerDef[], opts: WorkerOptions = {}, shared?: { store: MemoryStore; clock: FakeClock }) {
  const clock = shared?.clock ?? new FakeClock();
  const store = shared?.store ?? new MemoryStore({ now: clock.now });
  const logs: { ev: string; f: Record<string, unknown> }[] = [];
  const s = new Scheduler({
    store,
    defs: new Map(defs.map((d) => [d.command.entity, d])),
    crons: [],
    db: {},
    opts: { timers: clock, now: clock.now, log: (ev, f) => logs.push({ ev, f }), ...opts },
  });
  const status = (entity: string, id: string) => store.commands.get(`${entity}:${id}`)?.status;
  return { s, store, clock, logs, status };
}

/** Concurrency probe: counts overlapping executions globally and per key. */
function probe() {
  let cur = 0;
  const perKey = new Map<string, number>();
  const p = {
    max: 0,
    maxPerKey: new Map<string, number>(),
    finished: [] as string[],
    overlaps: [] as string[][],
    active: new Set<string>(),
    async slow(key: string, id: string, yields = 5) {
      cur++;
      p.max = Math.max(p.max, cur);
      const n = (perKey.get(key) ?? 0) + 1;
      perKey.set(key, n);
      p.maxPerKey.set(key, Math.max(p.maxPerKey.get(key) ?? 0, n));
      p.active.add(id);
      p.overlaps.push([...p.active]);
      for (let i = 0; i < yields; i++) await macro();
      p.active.delete(id);
      perKey.set(key, perKey.get(key)! - 1);
      cur--;
      p.finished.push(id);
    },
  };
  return p;
}

describe("Scheduler: discovery", () => {
  test("pending seeded after start ends done", async () => {
    const { s, store, status, logs } = setup([makeDef("sorteios")]);
    await s.start();
    const c = cmd("sorteios");
    store.seedCommand(c);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("done");
    expect(logs.some((l) => l.ev === "ic.worker.started")).toBe(true);
    expect(logs.find((l) => l.ev === "ic.command.done")?.f).toMatchObject({ entity: "sorteios", command: c.id });
    await s.stop();
  });

  test("subscription down: a pending command is still picked up by the periodic poll", async () => {
    const clock = new FakeClock();
    const store = new MemoryStore({ now: clock.now });
    store.subscribePending = () => () => {}; // a subscription that never delivers
    const { s, status } = setup([makeDef("sorteios")], { pollMs: 30_000 }, { store, clock });
    await s.start();
    const c = cmd("sorteios");
    store.seedCommand(c);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("pending");
    await clock.advance(30_000);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("done");
    await s.stop();
  });

  test("running seeded before start is resumed", async () => {
    const { s, store, status } = setup([makeDef("sorteios")]);
    const c = cmd("sorteios", { status: "running" });
    store.seedCommand(c);
    await s.start();
    await s.idle();
    expect(status("sorteios", c.id)).toBe("done");
    await s.stop();
  });

  test("scheduled with runAt = now + 1000 fires after 1000 ms, not before", async () => {
    const { s, store, clock, status } = setup([makeDef("sorteios")]);
    const c = cmd("sorteios", { status: "scheduled", runAt: T0 + 1000 });
    store.seedCommand(c);
    await s.start();
    await s.idle();
    await clock.advance(999);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("scheduled");
    await clock.advance(1);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("done");
    await s.stop();
  });

  test("scheduled after start is found by the periodic poll", async () => {
    const { s, store, clock, status } = setup([makeDef("sorteios")]);
    await s.start();
    const c = cmd("sorteios", { status: "scheduled", runAt: T0 + 40_000 });
    store.seedCommand(c);
    await clock.advance(39_999);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("scheduled");
    await clock.advance(1);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("done");
    await s.stop();
  });

  test("(Foco 5) runAt = now + 40 days: no timer above MAX_TIMER_DELAY_MS, fires once at 40 days", async () => {
    let runs = 0;
    const def = makeDef("sorteios", {
      hooks: {
        run: async () => {
          runs++;
          return null;
        },
      },
    });
    // pollMs of 20 days puts the 40-day runAt in the first listDue window, so the capped timer is exercised.
    const { s, store, clock, status } = setup([def], { pollMs: 20 * DAY, resubscribeMs: 20 * DAY });
    const c = cmd("sorteios", { status: "scheduled", runAt: T0 + 40 * DAY });
    store.seedCommand(c);
    await s.start();
    await clock.advance(39 * DAY);
    await s.idle();
    expect(runs).toBe(0);
    expect(status("sorteios", c.id)).toBe("scheduled");
    await clock.advance(DAY);
    await s.idle();
    expect(runs).toBe(1);
    expect(status("sorteios", c.id)).toBe("done");
    expect(clock.maxDelay).toBeLessThanOrEqual(MAX_TIMER_DELAY_MS);
    await s.stop();
  });

  test("(Foco 5) default pollMs: 40-day runAt never arms a timer above the cap and fires once", async () => {
    let runs = 0;
    const def = makeDef("sorteios", {
      hooks: {
        run: async () => {
          runs++;
          return null;
        },
      },
    });
    const { s, store, clock } = setup([def]);
    store.seedCommand(cmd("sorteios", { status: "scheduled", runAt: T0 + 40 * DAY }));
    await s.start();
    await clock.advance(39 * DAY);
    expect(runs).toBe(0);
    await clock.advance(DAY);
    await s.idle();
    expect(runs).toBe(1);
    expect(clock.maxDelay).toBeLessThanOrEqual(MAX_TIMER_DELAY_MS);
    await s.stop();
  }, 60_000);

  test("retry outcome is re-armed at `at`", async () => {
    let calls = 0;
    const def: HandlerDef = {
      ...makeDef("sorteios"),
      steps: {
        flaky: () => {
          calls++;
          if (calls === 1) throw new Error("boom");
          return 1;
        },
      },
      run: async (ctx) => ctx.steps.flaky!(),
    };
    const { s, store, clock, status } = setup([def]);
    const c = cmd("sorteios");
    store.seedCommand(c);
    await s.start();
    await s.idle();
    expect(calls).toBe(1);
    expect(status("sorteios", c.id)).toBe("running");
    await clock.advance(999); // backoff for attempt 1 is 1 s
    await s.idle();
    expect(calls).toBe(1);
    await clock.advance(1);
    await s.idle();
    expect(calls).toBe(2);
    expect(status("sorteios", c.id)).toBe("done");
    await s.stop();
  });

  test("sleep outcome is re-armed at `until`", async () => {
    const def = makeDef("sorteios", {
      hooks: {
        run: async (ctx) => {
          await ctx.sleep("5s");
          return 1;
        },
      },
    });
    const { s, store, clock, status } = setup([def]);
    const c = cmd("sorteios");
    store.seedCommand(c);
    await s.start();
    await s.idle();
    expect(status("sorteios", c.id)).toBe("running");
    await clock.advance(4999);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("running");
    await clock.advance(1);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("done");
    await s.stop();
  });
});

describe("Scheduler: queue", () => {
  test("concurrency 2 with five slow commands never runs more than two at once", async () => {
    const p = probe();
    const def = makeDef("sorteios", { hooks: { run: async (ctx) => p.slow("all", ctx.command.id) } });
    const { s, store, status } = setup([def], { concurrency: 2 });
    const cs = Array.from({ length: 5 }, () => cmd("sorteios"));
    await s.start();
    for (const c of cs) store.seedCommand(c);
    await s.idle();
    expect(p.max).toBe(2);
    for (const c of cs) expect(status("sorteios", c.id)).toBe("done");
    await s.stop();
  });

  test("queueBy grupo: sorteio and reabertura of the same group never overlap; other group runs in parallel", async () => {
    const p = probe();
    const run = async (ctx: RunCtx, args: Record<string, unknown>) => p.slow(String(args.grupo), ctx.command.id);
    const sorteio = makeDef("sorteios", { queueBy: "grupo", hooks: { run } });
    const reabertura = makeDef("reaberturas", { queueBy: "grupo", hooks: { run } });
    const { s, store, status } = setup([sorteio, reabertura], { concurrency: 3 });
    const a = cmd("sorteios", { args: { grupo: "g1" } });
    const b = cmd("reaberturas", { args: { grupo: "g1" } });
    const c = cmd("sorteios", { args: { grupo: "g2" } });
    store.seedCommand(a);
    store.seedCommand(b);
    store.seedCommand(c);
    await s.start();
    await s.idle();
    expect(p.maxPerKey.get("g1")).toBe(1);
    expect(p.overlaps.some((o) => o.includes(c.id) && (o.includes(a.id) || o.includes(b.id)))).toBe(true);
    // FIFO by createdAt within the scope.
    expect(p.finished.indexOf(a.id)).toBeLessThan(p.finished.indexOf(b.id));
    expect(status("sorteios", a.id)).toBe("done");
    expect(status("reaberturas", b.id)).toBe("done");
    expect(status("sorteios", c.id)).toBe("done");
    await s.stop();
  });

  test("(Foco 4) burst of 50: 25 in group A + 25 unique groups, concurrency 2", async () => {
    const p = probe();
    const def = makeDef("sorteios", {
      queueBy: "grupo",
      hooks: { run: async (ctx, args) => p.slow(String(args.grupo), ctx.command.id, 2) },
    });
    const { s, store, status } = setup([def], { concurrency: 2 });
    const groupA = Array.from({ length: 25 }, () => cmd("sorteios", { args: { grupo: "A" } }));
    const uniques = Array.from({ length: 25 }, (_, i) => cmd("sorteios", { args: { grupo: `u${i}` } }));
    for (const c of [...groupA, ...uniques]) store.seedCommand(c);
    await s.start();
    await s.idle();
    for (const c of [...groupA, ...uniques]) expect(status("sorteios", c.id)).toBe("done");
    expect(p.max).toBeLessThanOrEqual(2);
    expect(p.maxPerKey.get("A")).toBe(1);
    const lastA = Math.max(...groupA.map((c) => p.finished.indexOf(c.id)));
    expect(uniques.some((c) => p.finished.indexOf(c.id) < lastA)).toBe(true);
    // Group A still ran in createdAt order.
    const orderA = p.finished.filter((id) => groupA.some((c) => c.id === id));
    expect(orderA).toEqual(groupA.map((c) => c.id));
    await s.stop();
  });

  test("the same command never runs twice concurrently even if offered again", async () => {
    const p = probe();
    const def = makeDef("sorteios", { hooks: { run: async (ctx) => p.slow(ctx.command.id, ctx.command.id, 10) } });
    const { s, store, status } = setup([def], { concurrency: 2 });
    const c = cmd("sorteios", { status: "running" });
    store.seedCommand(c);
    await s.start();
    // Re-seeding as pending re-offers the same id through the subscription.
    store.seedCommand({ ...c, status: "pending" });
    await s.idle();
    expect(p.maxPerKey.get(c.id)).toBe(1);
    expect(status("sorteios", c.id)).toBe("done");
    await s.stop();
  });
});

describe("Scheduler: createdAt normalization (R3)", () => {
  test("future createdAt is clamped to now before the first execution", async () => {
    const { s, store, status } = setup([makeDef("sorteios")]);
    const c = cmd("sorteios", { createdAt: T0 + 10 * 60_000 });
    await s.start();
    store.seedCommand(c);
    await s.idle();
    const row = store.commands.get(`sorteios:${c.id}`)!;
    expect(row.createdAt).toBe(T0);
    expect(status("sorteios", c.id)).toBe("done");
    const rk = runKeyFor("sorteios", c.id, T0);
    expect([...store.steps.values()].every((st) => st.runKey === rk)).toBe(true);
    await s.stop();
  });

  test("createdAt within 60 s of now is left alone", async () => {
    const { s, store } = setup([makeDef("sorteios")]);
    const c = cmd("sorteios", { createdAt: T0 + 30_000 });
    await s.start();
    store.seedCommand(c);
    await s.idle();
    expect(store.commands.get(`sorteios:${c.id}`)!.createdAt).toBe(T0 + 30_000);
    await s.stop();
  });

  test("future createdAt on a command deleted before start: gone, nothing recreated", async () => {
    const p = probe();
    const def = makeDef("sorteios", { hooks: { run: async (ctx) => p.slow("x", ctx.command.id, 10) } });
    const { s, store, logs } = setup([def], { concurrency: 1 });
    const blocker = cmd("sorteios");
    const c = cmd("sorteios", { createdAt: T0 + 10 * 60_000 });
    await s.start();
    store.seedCommand(blocker);
    store.seedCommand(c);
    store.deleteCommand("sorteios", c.id);
    await s.idle();
    expect(store.commands.has(`sorteios:${c.id}`)).toBe(false);
    expect(logs.some((l) => l.ev === "ic.command.gone" && l.f.command === c.id)).toBe(true);
    await s.stop();
  });
});

describe("Scheduler: lock and shutdown", () => {
  test("second Scheduler with the same lockSlot processes nothing while the first lives; takes over after stop()", async () => {
    const ran: string[] = [];
    const defFor = (who: string) =>
      makeDef("sorteios", {
        hooks: {
          run: async (ctx) => {
            ran.push(`${who}:${ctx.command.id}`);
            return null;
          },
        },
      });
    const one = setup([defFor("one")], { lockSlot: "w" });
    const two = setup([defFor("two")], { lockSlot: "w" }, { store: one.store, clock: one.clock });
    await one.s.start();
    let twoStarted = false;
    const twoStart = two.s.start().then(() => (twoStarted = true));
    await macro();
    const c1 = cmd("sorteios");
    one.store.seedCommand(c1);
    await one.s.idle();
    await one.clock.advance(60_000); // well past staleness: the first keeps heartbeating
    expect(twoStarted).toBe(false);
    expect(ran).toEqual([`one:${c1.id}`]);

    await one.s.stop();
    expect(one.store.locks.has("w")).toBe(false);
    const c2 = cmd("sorteios");
    one.store.seedCommand(c2);
    await one.clock.advance(10_000);
    await twoStart;
    await two.s.idle();
    expect(ran).toEqual([`one:${c1.id}`, `two:${c2.id}`]);
    await two.s.stop();
  });

  test("a stale lock (heartbeat older than 30 s) is taken over", async () => {
    const { s, store, clock, status } = setup([makeDef("sorteios")], { lockSlot: "w" });
    store.locks.set("w", { heartbeatAt: T0 - 10_000 });
    const c = cmd("sorteios");
    store.seedCommand(c);
    let started = false;
    const p = s.start().then(() => (started = true));
    await clock.advance(15_000);
    expect(started).toBe(false);
    expect(status("sorteios", c.id)).toBe("pending");
    await clock.advance(10_000);
    await p;
    await s.idle();
    expect(status("sorteios", c.id)).toBe("done");
    await s.stop();
  });

  test("acquireLock without wait throws while a fresh lock is held", async () => {
    const clock = new FakeClock();
    const store = new MemoryStore({ now: clock.now });
    store.locks.set("w", { heartbeatAt: T0 });
    await expect(acquireLock(store, "w", { wait: false })).rejects.toThrow();
    store.locks.set("w", { heartbeatAt: T0 - LOCK_STALE_MS - 1 });
    await acquireLock(store, "w", { wait: false });
    expect(store.locks.get("w")!.heartbeatAt).toBe(T0);
  });

  test("heartbeat every 10 s while alive", async () => {
    const { s, store, clock } = setup([makeDef("sorteios")], { lockSlot: "w" });
    await s.start();
    await clock.advance(10_000);
    expect(store.locks.get("w")!.heartbeatAt).toBe(T0 + 10_000);
    await clock.advance(10_000);
    expect(store.locks.get("w")!.heartbeatAt).toBe(T0 + 20_000);
    await s.stop();
  });

  test("stop() with an execution in progress waits for it to finish", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const def = makeDef("sorteios", {
      hooks: {
        run: async () => {
          await gate;
          return 1;
        },
      },
    });
    const { s, store, status, logs } = setup([def], { lockSlot: "w" });
    const c = cmd("sorteios");
    await s.start();
    store.seedCommand(c);
    await macro();
    let stopped = false;
    const stopping = s.stop().then(() => (stopped = true));
    await macro();
    expect(stopped).toBe(false);
    expect(store.locks.has("w")).toBe(true);
    // No new work is taken while draining.
    const late = cmd("sorteios");
    store.seedCommand(late);
    release();
    await stopping;
    expect(status("sorteios", c.id)).toBe("done");
    expect(status("sorteios", late.id)).toBe("pending");
    expect(store.locks.has("w")).toBe(false);
    expect(logs.some((l) => l.ev === "ic.worker.stopped")).toBe(true);
  });

  test("stop() gives up after drainMs and still releases the lock", async () => {
    const def = makeDef("sorteios", { hooks: { run: () => new Promise(() => {}) } });
    const { s, store, clock, logs } = setup([def], { lockSlot: "w" });
    await s.start();
    store.seedCommand(cmd("sorteios"));
    await macro();
    let stopped = false;
    const stopping = s.stop().then(() => (stopped = true));
    await clock.advance(19_999);
    expect(stopped).toBe(false);
    await clock.advance(1);
    await stopping;
    expect(store.locks.has("w")).toBe(false);
    expect(logs.find((l) => l.ev === "ic.worker.stopped")?.f).toMatchObject({ abandoned: 1 });
  });

  test("stop() while waiting for the lock returns without processing", async () => {
    const { s, store, clock } = setup([makeDef("sorteios")], { lockSlot: "w" });
    store.locks.set("w", { heartbeatAt: T0 });
    const c = cmd("sorteios");
    store.seedCommand(c);
    const p = s.start();
    await macro();
    await s.stop();
    await p;
    await clock.advance(120_000);
    expect(store.commands.get(`sorteios:${c.id}`)!.status).toBe("pending");
    expect(store.locks.get("w")!.heartbeatAt).toBe(T0);
  });
});

describe("Scheduler: Task 6 review carries", () => {
  test("the heartbeat keeps refreshing during drain while the lock is held", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const def = makeDef("sorteios", { hooks: { run: () => gate.then(() => 1) } });
    const { s, store, clock } = setup([def], { lockSlot: "w" });
    await s.start();
    store.seedCommand(cmd("sorteios"));
    await macro();
    const stopping = s.stop();
    await clock.advance(15_000);
    expect(store.locks.get("w")!.heartbeatAt).toBe(T0 + 10_000);
    release();
    await stopping;
    expect(store.locks.has("w")).toBe(false);
  });

  test("stop() is idempotent: a second call returns the in-progress stop", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const def = makeDef("sorteios", { hooks: { run: () => gate.then(() => 1) } });
    const { s, store, logs } = setup([def], { lockSlot: "w" });
    await s.start();
    store.seedCommand(cmd("sorteios"));
    await macro();
    const p1 = s.stop();
    const p2 = s.stop();
    expect(p2).toBe(p1);
    let secondDone = false;
    void p2.then(() => (secondDone = true));
    await macro();
    expect(secondDone).toBe(false);
    release();
    await p2;
    expect(store.locks.has("w")).toBe(false);
    expect(logs.filter((l) => l.ev === "ic.worker.stopped")).toHaveLength(1);
  });

  test("a transient store error while waiting for the lock is logged and retried", async () => {
    const { s, store, clock, logs, status } = setup([makeDef("sorteios")], { lockSlot: "w" });
    store.inject({ kind: "transient", times: 2, on: "transact" });
    const c = cmd("sorteios");
    store.seedCommand(c);
    let started = false;
    const p = s.start().then(() => (started = true));
    await macro();
    expect(started).toBe(false);
    expect(logs.find((l) => l.ev === "ic.worker.lock_error")?.f).toEqual({ errorClass: "StoreTransientError" });
    await clock.advance(10_000);
    await p;
    await s.idle();
    expect(status("sorteios", c.id)).toBe("done");
    expect(logs.filter((l) => l.ev === "ic.worker.lock_error")).toHaveLength(2);
    await s.stop();
  });
});

describe("Scheduler: robustness", () => {
  test("non-determinism under devReplayTwice is logged, not thrown, and not re-run", async () => {
    let runs = 0;
    const def: HandlerDef = {
      ...makeDef("sorteios"),
      steps: { a: () => 1 },
      run: async (ctx) => {
        runs++;
        // A new step name on every run: the replay check sees a step that would execute.
        await ctx.step(`passo${runs}`, () => 1);
        return 1;
      },
    };
    const { s, store, status, logs, clock } = setup([def], { devReplayTwice: true });
    const c = cmd("sorteios");
    store.seedCommand(c);
    await s.start();
    await s.idle();
    await clock.advance(120_000);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("done");
    expect(logs.some((l) => l.ev === "ic.command.error" && l.f.errorClass === "NonDeterminismError")).toBe(true);
    expect(runs).toBe(2); // the real run plus the replay check, nothing more
    await s.stop();
  });

  test("failed with EXPIRED logs ic.command.expired", async () => {
    const def: HandlerDef = { ...makeDef("sorteios"), command: { ...makeDef("sorteios").command, maxQueueAgeMs: 1000 } };
    const { s, store, logs } = setup([def]);
    const c = cmd("sorteios", { createdAt: T0 - 5000 });
    store.seedCommand(c);
    await s.start();
    await s.idle();
    expect(logs.find((l) => l.ev === "ic.command.expired")?.f).toMatchObject({ command: c.id, code: "EXPIRED" });
    await s.stop();
  });
});

describe("Scheduler: orphaned running rows (R11)", () => {
  test("execute throws -> the command is retried with backoff and finishes", async () => {
    let calls = 0;
    const def: HandlerDef = {
      ...makeDef("sorteios"),
      // Bypasses resolveRetry: backoffMs throws inside execute on the first step error.
      retry: { ...resolveRetry(), initialInterval: "1sec" },
      run: async (ctx) => {
        await ctx.step("a", () => {
          calls++;
          if (calls === 1) throw new Error("boom");
          return 1;
        });
        return { ok: true };
      },
    };
    const { s, store, status, logs, clock } = setup([def]);
    const c = cmd("sorteios");
    store.seedCommand(c);
    await s.start();
    await s.idle();
    expect(status("sorteios", c.id)).toBe("running");
    expect(logs.some((l) => l.ev === "ic.command.error" && l.f.errorClass === "Error")).toBe(true);
    expect(logs.some((l) => l.ev === "ic.command.retry" && l.f.command === c.id)).toBe(true);
    await clock.advance(5_000);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("done");
    await s.stop();
  });

  test("the periodic poll picks up a stray running row with null availableAt", async () => {
    const { s, store, status, clock } = setup([makeDef("sorteios")], { pollMs: 30_000 });
    await s.start();
    await s.idle();
    // Appears after the boot recovery: no subscription or listDue reaches it.
    const c = cmd("sorteios", { status: "running" });
    store.seedCommand(c);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("running");
    await clock.advance(30_000);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("done");
    await s.stop();
  });
});

describe("Scheduler: deadline watchdog (R12)", () => {
  const MIN = 60_000;
  function deadlineDef(run: HandlerDef["run"]): HandlerDef {
    const base = makeDef("sorteios");
    return { ...base, command: { ...base.command, deadlineMs: 10 * MIN }, run };
  }

  test("a hung step past the deadline ends EXPIRED and frees the worker; its late resolution writes nothing", async () => {
    let release!: () => void;
    const hung = new Promise<void>((r) => (release = r));
    const def = deadlineDef(async (ctx) =>
      ctx.step("a", async (s) => {
        s.progress("waiting");
        await hung;
        return s.done([{ chunk: "late" }], { ok: true });
      }),
    );
    // devReplayTwice: the watchdog's terminal is not replay-checked (the hung step never finished).
    const { s, store, status, clock, logs } = setup([def], { devReplayTwice: true });
    const c = cmd("sorteios");
    store.seedCommand(c);
    await s.start();
    await macro();
    expect(status("sorteios", c.id)).toBe("running");
    await clock.advance(10 * MIN - 1);
    expect(status("sorteios", c.id)).toBe("running");
    await clock.advance(1);
    await s.idle(); // the running slot is free
    const r = store.commands.get(`sorteios:${c.id}`)!;
    expect(r.status).toBe("failed");
    expect((r as any).errorCode).toBe("EXPIRED");
    expect(logs.some((l) => l.ev === "ic.command.expired" && l.f.command === c.id)).toBe(true);
    expect(logs.some((l) => l.ev === "ic.command.error")).toBe(false);

    let writes = 0;
    const orig = store.transact.bind(store);
    store.transact = async (ops) => {
      writes++;
      return orig(ops);
    };
    release();
    for (let i = 0; i < 10; i++) await macro();
    await clock.advance(60_000);
    expect(writes).toBe(0);
    expect(store.businessLog).toEqual([]);
    expect(store.commands.get(`sorteios:${c.id}`)!.status).toBe("failed");
    await s.stop();
  });

  test('sleep("1d") under a 10m deadline ends EXPIRED at 10m', async () => {
    const def = deadlineDef(async (ctx) => {
      await ctx.sleep("1d");
      return { ok: true };
    });
    const { s, store, status, clock } = setup([def]);
    const c = cmd("sorteios");
    store.seedCommand(c);
    await s.start();
    await s.idle();
    expect(status("sorteios", c.id)).toBe("running");
    await clock.advance(10 * MIN - 1);
    await s.idle();
    expect(status("sorteios", c.id)).toBe("running");
    await clock.advance(1);
    await s.idle();
    const r = store.commands.get(`sorteios:${c.id}`)!;
    expect(r.status).toBe("failed");
    expect((r as any).errorCode).toBe("EXPIRED");
    await s.stop();
  });
});

