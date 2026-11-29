// The ic-history-cleanup planner against the real server (v2 test app).
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { id as newId } from "@instantdb/admin";
import { HISTORY_BATCH, planHistoryBatch } from "../../src/engine/history-cleanup";
import { uniqueValue } from "../../src/define/unique";
import { adminIC2, novoPrefixo } from "../helpers";
import { sortear } from "../app/schema";

setDefaultTimeout(60_000);

const prefixo = novoPrefixo("history");
const admin = adminIC2() as any;
const DAY = 86_400_000;
const steps: string[] = [];
const runs: string[] = [];
const grupos: string[] = [];
const comandos: string[] = [];

afterAll(async () => {
  await admin.transact([
    ...steps.map((s) => admin.tx.icSteps[s].delete()),
    ...runs.map((r) => admin.tx.icRuns[r].delete()),
    ...comandos.map((c) => admin.tx.sorteios[c].delete()),
    ...grupos.map((g) => admin.tx.grupos[g].delete()),
  ]);
});

async function step(daysAgo: number, now: number) {
  const sid = newId();
  steps.push(sid);
  await admin.transact(
    admin.tx.icSteps[sid].create({
      key: `${prefixo}:${sid}`,
      runKey: `${prefixo}:run`,
      owner: "test",
      name: "step",
      createdAt: now - daysAgo * DAY,
    }),
  );
  return sid;
}

async function run(status: string, daysAgo: number, now: number) {
  const rid = newId();
  runs.push(rid);
  const at = now - daysAgo * DAY;
  await admin.transact(
    admin.tx.icRuns[rid].create({
      key: `${prefixo}:${rid}`,
      name: `${prefixo}-cron`,
      scheduledFor: at,
      status,
      availableAt: at,
      attempts: 1,
      createdAt: at,
      ...(status === "done" || status === "failed" ? { finishedAt: at } : {}),
    }),
  );
  return rid;
}

const exists = async (entity: string, rid: string) =>
  ((await admin.query({ [entity]: { $: { where: { id: rid } } } })) as Record<string, unknown[]>)[entity]!.length === 1;

describe("planHistoryBatch (real server)", () => {
  test("deletes old steps and finished runs; keeps recent ones, running/pending runs and command rows", async () => {
    const now = Date.now();
    const old = await step(31, now);
    const recent = await step(29, now);
    const runOld = await run("done", 31, now);
    const runFailedOld = await run("failed", 31, now);
    const runRecent = await run("done", 29, now);
    const runRunning = await run("running", 31, now);
    const runPending = await run("pending", 31, now);

    const grupo = newId();
    grupos.push(grupo);
    const cmd = newId();
    comandos.push(cmd);
    await admin.transact([
      admin.tx.grupos[grupo].create({ titulo: `${prefixo}-grupo`, status: "aberto" }),
      admin.tx.sorteios[cmd]
        .create({ status: "done", createdAt: now - 60 * DAY, attempts: 1, rodada: 1, chave: uniqueValue(sortear, { grupo, rodada: 1 }) })
        .link({ grupo }),
    ]);

    // Batches until empty (the shared test app may hold other old rows).
    let b: Awaited<ReturnType<typeof planHistoryBatch>>;
    do {
      b = await planHistoryBatch(admin, now);
      expect(b.ops.length).toBeLessThanOrEqual(HISTORY_BATCH);
      if (b.ops.length) await admin.transact(b.ops as never);
    } while (b.ops.length === HISTORY_BATCH);

    expect(await exists("icSteps", old)).toBe(false);
    expect(await exists("icSteps", recent)).toBe(true);
    expect(await exists("icRuns", runOld)).toBe(false);
    expect(await exists("icRuns", runFailedOld)).toBe(false);
    expect(await exists("icRuns", runRecent)).toBe(true);
    expect(await exists("icRuns", runRunning)).toBe(true);
    expect(await exists("icRuns", runPending)).toBe(true);
    expect(await exists("sorteios", cmd)).toBe(true);
  });

  test("respects a small batch size", async () => {
    const now = Date.now();
    await step(40, now);
    await step(40, now);
    const b = await planHistoryBatch(admin, now, 30, 1);
    expect(b.ops).toHaveLength(1);
    expect(b.steps).toBe(1);
  });
});
