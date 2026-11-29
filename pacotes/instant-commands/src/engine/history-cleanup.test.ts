import { describe, expect, test } from "bun:test";
import { CommandDefinitionError } from "../errors";
import { HISTORY_BATCH, historyCleanupCron, planHistoryBatch } from "./history-cleanup";

const DAY = 86_400_000;
const NOW = 100 * DAY;

type Row = { id: string; createdAt?: number; status?: string; finishedAt?: number | null };
function fakeDb(data: { icSteps: Row[]; icRuns: Row[] }) {
  const tx = new Proxy({}, { get: (_, ent: string) => new Proxy({}, { get: (_2, id: string) => ({ delete: () => ({ ent, id }) }) }) });
  return {
    tx,
    async query(q: any) {
      if (q.icSteps) {
        const cut = q.icSteps.$.where.createdAt.$lt;
        return { icSteps: data.icSteps.filter((s) => s.createdAt! < cut).slice(0, q.icSteps.$.limit) };
      }
      const st: string[] = q.icRuns.$.where.status.$in;
      return { icRuns: data.icRuns.filter((r) => st.includes(r.status!)) };
    },
  };
}

describe("planHistoryBatch", () => {
  test("deletes steps older than retention and finished runs; keeps recent, running and pending", async () => {
    const db = fakeDb({
      icSteps: [
        { id: "s31", createdAt: NOW - 31 * DAY },
        { id: "s29", createdAt: NOW - 29 * DAY },
      ],
      icRuns: [
        { id: "rd", status: "done", finishedAt: NOW - 31 * DAY },
        { id: "rf", status: "failed", finishedAt: NOW - 31 * DAY },
        { id: "rc", status: "cancelled", finishedAt: NOW - 40 * DAY },
        { id: "rnew", status: "done", finishedAt: NOW - 29 * DAY },
        { id: "rrun", status: "running", finishedAt: null },
        { id: "rpend", status: "pending", finishedAt: NOW - 90 * DAY },
      ],
    });
    const b = await planHistoryBatch(db as never, NOW);
    expect(b.ops).toEqual([
      { ent: "icSteps", id: "s31" },
      { ent: "icRuns", id: "rd" },
      { ent: "icRuns", id: "rf" },
      { ent: "icRuns", id: "rc" },
    ]);
    expect([b.steps, b.runs]).toEqual([1, 3]);
  });

  test("never exceeds the batch size and fills the remainder with runs", async () => {
    const icSteps = Array.from({ length: 3 }, (_, k) => ({ id: `s${k}`, createdAt: 0 }));
    const icRuns = Array.from({ length: 5 }, (_, k) => ({ id: `r${k}`, status: "done", finishedAt: 0 }));
    const db = fakeDb({ icSteps, icRuns });
    expect((await planHistoryBatch(db as never, NOW, 30, 2)).ops).toHaveLength(2);
    const b = await planHistoryBatch(db as never, NOW, 30, 4);
    expect([b.ops.length, b.steps, b.runs]).toEqual([4, 3, 1]);
    expect(HISTORY_BATCH).toBe(500);
  });

  test("retentionDays moves the cut", async () => {
    const db = fakeDb({ icSteps: [{ id: "s", createdAt: NOW - 8 * DAY }], icRuns: [] });
    expect((await planHistoryBatch(db as never, NOW, 7)).ops).toHaveLength(1);
    expect((await planHistoryBatch(db as never, NOW, 30)).ops).toHaveLength(0);
  });
});

describe("historyCleanupCron", () => {
  test("defaults", () => {
    const c = historyCleanupCron();
    expect(c.name).toBe("ic-history-cleanup");
    expect(c.schedule).toBe("0 5 * * *");
    expect(c.timezone).toBeUndefined();
  });
  test("options", () => {
    const c = historyCleanupCron({ schedule: "0 3 * * *", timezone: "America/Sao_Paulo", retentionDays: 7 });
    expect([c.schedule, c.timezone]).toEqual(["0 3 * * *", "America/Sao_Paulo"]);
  });
  test.each([0, -1, 1.5, Number.NaN])("retentionDays %p is a definition error", (n) => {
    expect(() => historyCleanupCron({ retentionDays: n })).toThrow(CommandDefinitionError);
  });
  test("bad schedule or timezone is a definition error", () => {
    expect(() => historyCleanupCron({ schedule: "nope" })).toThrow(CommandDefinitionError);
    expect(() => historyCleanupCron({ timezone: "Mars/Base" })).toThrow(CommandDefinitionError);
  });
});
