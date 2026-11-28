import { describe, expect, test } from "bun:test";
import { MemoryStore } from "./memory-store";
import {
  StoreExistsError,
  StoreMissingError,
  StoreRejectedError,
  StoreUniqueError,
  StoreTransientError,
  type CommandRow,
  type StepRow,
} from "./store";

const cmd = (id: string, over: Partial<CommandRow> = {}): CommandRow => ({
  id,
  entity: "e",
  status: "pending",
  createdAt: 1,
  attempts: 0,
  args: {},
  ...over,
});
const step = (id: string): StepRow => ({
  id,
  key: id,
  runKey: "rk",
  owner: "o",
  name: id,
  output: null,
  createdAt: 1,
});

describe("MemoryStore refusals", () => {
  test("createStep on existing id throws and applies nothing else", async () => {
    const s = new MemoryStore();
    s.seedCommand(cmd("c"));
    await s.transact([{ op: "createStep", row: step("s1") }]);
    await expect(
      s.transact([
        { op: "updateCommand", entity: "e", id: "c", data: { status: "running" } },
        { op: "business", chunk: "b" },
        { op: "createStep", row: step("s1") },
      ]),
    ).rejects.toBeInstanceOf(StoreExistsError);
    expect((await s.loadCommand("e", "c"))!.status).toBe("pending");
    expect(s.businessLog).toEqual([]);
  });

  test("updateCommand on missing or deleted command throws without recreating", async () => {
    const s = new MemoryStore();
    const op = { op: "updateCommand", entity: "e", id: "c", data: { status: "done" } } as const;
    await expect(s.transact([op])).rejects.toBeInstanceOf(StoreMissingError);
    s.seedCommand(cmd("c"));
    s.deleteCommand("e", "c");
    await expect(s.transact([op])).rejects.toBeInstanceOf(StoreMissingError);
    expect(await s.loadCommand("e", "c")).toBeNull();
  });

  test("createCommand on existing id throws", async () => {
    const s = new MemoryStore();
    await s.transact([{ op: "createCommand", entity: "e", id: "c", data: { status: "scheduled", runAt: 5 } }]);
    expect((await s.loadCommand("e", "c"))!.runAt).toBe(5);
    await expect(
      s.transact([{ op: "createCommand", entity: "e", id: "c", data: {} }]),
    ).rejects.toBeInstanceOf(StoreExistsError);
  });

  test("duplicate uniqueValue per entity throws StoreUniqueError and aborts everything", async () => {
    const s = new MemoryStore();
    s.seedCommand(cmd("a", { uniqueValue: "u" }));
    await expect(
      s.transact([
        { op: "business", chunk: 1 },
        { op: "createCommand", entity: "e", id: "n", data: { uniqueValue: "u" } },
      ]),
    ).rejects.toBeInstanceOf(StoreUniqueError);
    expect(s.businessLog).toEqual([]);
    expect(await s.loadCommand("e", "n")).toBeNull();
    // update colliding with another row is refused too
    s.seedCommand(cmd("b", { uniqueValue: "v" }));
    await expect(
      s.transact([{ op: "updateCommand", entity: "e", id: "b", data: { uniqueValue: "u" } }]),
    ).rejects.toBeInstanceOf(StoreUniqueError);
    // other entity may reuse the value; a row may keep its own value
    await s.transact([
      { op: "createCommand", entity: "other", id: "n", data: { uniqueValue: "u" } },
      { op: "updateCommand", entity: "e", id: "a", data: { uniqueValue: "u", attempts: 1 } },
    ]);
  });

  test("business chunks apply in order on commit", async () => {
    const s = new MemoryStore();
    await s.transact([
      { op: "business", chunk: 1 },
      { op: "business", chunk: 2 },
    ]);
    expect(s.businessLog).toEqual([1, 2]);
  });
});

describe("MemoryStore faults", () => {
  test("loseResponse applies then throws transient", async () => {
    const s = new MemoryStore();
    s.inject({ kind: "loseResponse", when: (ops) => ops.some((o) => o.op === "createStep") });
    await expect(s.transact([{ op: "createStep", row: step("s") }])).rejects.toBeInstanceOf(
      StoreTransientError,
    );
    expect(await s.getStep("s")).not.toBeNull();
  });

  test("transient times:2 throws twice then works, without applying", async () => {
    const s = new MemoryStore();
    s.inject({ kind: "transient", times: 2 });
    const ops = [{ op: "createStep", row: step("s") }] as const;
    await expect(s.transact([...ops])).rejects.toBeInstanceOf(StoreTransientError);
    await expect(s.transact([...ops])).rejects.toBeInstanceOf(StoreTransientError);
    expect(await s.getStep("s")).toBeNull();
    await s.transact([...ops]);
    expect(await s.getStep("s")).not.toBeNull();
  });

  test("transient on read affects reads only", async () => {
    const s = new MemoryStore();
    s.inject({ kind: "transient", times: 1, on: "read" });
    await s.transact([{ op: "business", chunk: 1 }]);
    await expect(s.loadCommand("e", "c")).rejects.toBeInstanceOf(StoreTransientError);
    expect(await s.loadCommand("e", "c")).toBeNull();
  });

  test("rejectBusiness fails the whole transaction", async () => {
    const s = new MemoryStore();
    s.inject({ kind: "rejectBusiness", when: (c) => c === "bad", as: "missing" });
    await expect(
      s.transact([{ op: "createStep", row: step("s") }, { op: "business", chunk: "bad" }]),
    ).rejects.toBeInstanceOf(StoreMissingError);
    expect(await s.getStep("s")).toBeNull();
    s.inject({ kind: "rejectBusiness", when: () => true, as: "rejected" });
    await expect(s.transact([{ op: "business", chunk: "x" }])).rejects.toBeInstanceOf(
      StoreRejectedError,
    );
  });
});

describe("MemoryStore queries", () => {
  test("listDue orders by runAt ?? availableAt and filters status/until", async () => {
    const s = new MemoryStore();
    s.seedCommand(cmd("a", { status: "scheduled", runAt: 30 }));
    s.seedCommand(cmd("b", { status: "running", availableAt: 10 }));
    s.seedCommand(cmd("c", { status: "scheduled", runAt: 20, availableAt: 99 }));
    s.seedCommand(cmd("d", { status: "scheduled", runAt: 500 }));
    s.seedCommand(cmd("e2", { status: "pending", runAt: 1 }));
    const rows = await s.listDue("e", 100, 10);
    expect(rows.map((r) => r.id)).toEqual(["b", "c", "a"]);
    expect((await s.listDue("e", 100, 2)).length).toBe(2);
  });

  test("listByStatus", async () => {
    const s = new MemoryStore();
    s.seedCommand(cmd("a"));
    s.seedCommand(cmd("b", { status: "done" }));
    expect((await s.listByStatus("e", ["pending"], 10)).map((r) => r.id)).toEqual(["a"]);
  });

  test("listSteps by runKey", async () => {
    const s = new MemoryStore();
    await s.transact([{ op: "createStep", row: step("s1") }, { op: "createStep", row: { ...step("s2"), runKey: "other" } }]);
    expect((await s.listSteps("rk")).map((r) => r.id)).toEqual(["s1"]);
  });

  test("subscribePending fires when a command enters or leaves pending", async () => {
    const s = new MemoryStore();
    const seen: string[][] = [];
    const off = s.subscribePending("e", (rows) => seen.push(rows.map((r) => r.id)));
    s.seedCommand(cmd("a"));
    await s.transact([{ op: "updateCommand", entity: "e", id: "a", data: { status: "running" } }]);
    await s.transact([{ op: "business", chunk: 1 }]); // no change: no call
    off();
    s.seedCommand(cmd("b"));
    expect(seen).toEqual([[], ["a"], []]);
  });
});

describe("MemoryStore crons and locks", () => {
  test("schedule, cron runs and lock", async () => {
    const s = new MemoryStore({ now: () => 42 });
    expect(s.now()).toBe(42);
    const row = { name: "n", schedule: "* * * * *", timezone: null, nextRunAt: 1, lastRunAt: null };
    await s.putSchedule(row);
    expect(await s.getSchedule("n")).toEqual(row);
    expect(await s.tryCreateLock("slot", 1)).toBe(true);
    expect(await s.tryCreateLock("slot", 2)).toBe(false);
    await s.heartbeatLock("slot", 9);
    expect(await s.readLock("slot")).toEqual({ heartbeatAt: 9 });
    await s.releaseLock("slot");
    expect(await s.readLock("slot")).toBeNull();
    expect(await s.tryCreateLock("slot", 3)).toBe(true);
    expect(await s.loadCronRun("x")).toBeNull();
    expect(await s.listDueCronRuns(10, 10)).toEqual([]);
  });
});

describe("MemoryStore keys, unique attr and created args", () => {
  test("createStep: same id is StoreExistsError; another id with the same key is StoreUniqueError; getStep by key", async () => {
    const s = new MemoryStore();
    await s.transact([{ op: "createStep", row: step("s1") }]);
    await expect(s.transact([{ op: "createStep", row: step("s1") }])).rejects.toBeInstanceOf(StoreExistsError);
    await expect(
      s.transact([{ op: "business", chunk: 1 }, { op: "createStep", row: { ...step("s2"), key: "s1" } }]),
    ).rejects.toBeInstanceOf(StoreUniqueError);
    expect(s.businessLog).toEqual([]);
    expect((await s.getStep("s1"))!.id).toBe("s1");
    expect(await s.getStep("s2")).toBeNull();
  });

  test("createCronRun: another id with the same key is StoreUniqueError", async () => {
    const s = new MemoryStore();
    const run = { id: "a", key: "k", name: "c", scheduledFor: 1, status: "pending" as const, availableAt: 1, attempts: 0, errorCode: null, createdAt: 1, finishedAt: null };
    await s.transact([{ op: "createCronRun", row: run }]);
    await expect(s.transact([{ op: "createCronRun", row: { ...run, id: "b" } }])).rejects.toBeInstanceOf(StoreUniqueError);
  });

  test("uniqueAttrs: writing the attr updates uniqueValue, so a released key can be reused", async () => {
    const s = new MemoryStore({ uniqueAttrs: { e: "chave" } });
    s.seedCommand(cmd("a", { uniqueValue: "u" }));
    await expect(
      s.transact([{ op: "createCommand", entity: "e", id: "n", data: { chave: "u" } }]),
    ).rejects.toBeInstanceOf(StoreUniqueError);
    await s.transact([{ op: "updateCommand", entity: "e", id: "a", data: { chave: "u:erro:a" } }]);
    expect((await s.loadCommand("e", "a"))!.uniqueValue).toBe("u:erro:a");
    await s.transact([{ op: "createCommand", entity: "e", id: "n", data: { chave: "u" } }]);
    expect((await s.loadCommand("e", "n"))!.uniqueValue).toBe("u");
  });

  test("createCommand puts non-engine keys in args (not the unique attr)", async () => {
    const s = new MemoryStore({ uniqueAttrs: { e: "chave" } });
    await s.transact([
      { op: "createCommand", entity: "e", id: "n", data: { grupo: "g1", rodada: 2, chave: "k", status: "scheduled", runAt: 5, createdAt: 1, attempts: 0 } },
    ]);
    const r = (await s.loadCommand("e", "n"))!;
    expect(r.args).toEqual({ grupo: "g1", rodada: 2 });
    expect(r).toMatchObject({ status: "scheduled", runAt: 5, uniqueValue: "k" });
  });
});
