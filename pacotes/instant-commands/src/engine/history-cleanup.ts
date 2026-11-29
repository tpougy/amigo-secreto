// Built-in cron `ic-history-cleanup`: deletes old engine history (`icSteps`, finished `icRuns`) in
// batches. `startWorker` registers it unless `history: false`. Command rows are never touched.
import { cron } from "../admin/handler";
import { CommandDefinitionError } from "../errors";
import type { CronDef } from "./handler-def";

export const HISTORY_CRON_NAME = "ic-history-cleanup";
export const HISTORY_DEFAULT_SCHEDULE = "0 5 * * *";
export const HISTORY_DEFAULT_RETENTION_DAYS = 30;
/** Operations per batch (one commit). */
export const HISTORY_BATCH = 500;
/** Batches per run (the rest waits for the next run). */
const MAX_BATCHES = 200;
const FINISHED = ["done", "failed", "cancelled"];
const DAY_MS = 24 * 60 * 60 * 1000;

export type HistoryOptions = {
  /** Rows older than this are deleted. Positive integer, default 30. */
  retentionDays?: number;
  /** Cron pattern, default `"0 5 * * *"`. */
  schedule?: string;
  /** IANA time zone of the schedule; default the process time zone (as in `cron()`). */
  timezone?: string;
};

export type HistoryBatch = { ops: unknown[]; steps: number; runs: number };

/** The part of the admin db the planner uses. */
type PlannerDb = { query(q: any): Promise<any>; tx: any };

const time = (d: unknown) => new Date(d as string | number | Date).getTime();

/**
 * One batch of at most `batch` deletions: first `icSteps` with `createdAt` before `now - retention`
 * (all of them, from commands and crons), then finished `icRuns` with `finishedAt` before the cut.
 * Only builds the operations; the caller commits.
 */
export async function planHistoryBatch(
  db: PlannerDb,
  now: number,
  retentionDays = HISTORY_DEFAULT_RETENTION_DAYS,
  batch = HISTORY_BATCH,
): Promise<HistoryBatch> {
  const cut = now - retentionDays * DAY_MS;
  const { icSteps } = await db.query({ icSteps: { $: { where: { createdAt: { $lt: cut } }, limit: batch } } });
  const ops: unknown[] = (icSteps as { id: string }[]).map((s) => db.tx.icSteps[s.id].delete());
  const room = batch - ops.length;
  let runs = 0;
  if (room > 0) {
    // `finishedAt` is not indexed: filter here (few runs per month).
    const { icRuns } = await db.query({ icRuns: { $: { where: { status: { $in: FINISHED } } } } });
    const old = (icRuns as { id: string; finishedAt?: unknown }[])
      .filter((r) => r.finishedAt != null && time(r.finishedAt) < cut)
      .slice(0, room);
    for (const r of old) ops.push(db.tx.icRuns[r.id].delete());
    runs = old.length;
  }
  return { ops, steps: icSteps.length, runs };
}

/** The cron definition. Throws `CommandDefinitionError` on an invalid option, schedule or timezone. */
export function historyCleanupCron(o: HistoryOptions = {}): CronDef {
  const retentionDays = o.retentionDays ?? HISTORY_DEFAULT_RETENTION_DAYS;
  if (!Number.isInteger(retentionDays) || retentionDays <= 0) {
    throw new CommandDefinitionError(HISTORY_CRON_NAME, [`history.retentionDays must be a positive integer, got ${String(retentionDays)}`]);
  }
  return cron({
    name: HISTORY_CRON_NAME,
    schedule: o.schedule ?? HISTORY_DEFAULT_SCHEDULE,
    ...(o.timezone !== undefined ? { timezone: o.timezone } : {}),
    async run(ctx) {
      const total = { steps: 0, runs: 0 };
      for (let i = 0; i < MAX_BATCHES; i++) {
        const r = await ctx.step(`batch-${i}`, async (s) => {
          const b = await planHistoryBatch(s.db as unknown as PlannerDb, Date.now(), retentionDays);
          return s.commit(b.ops, { steps: b.steps, runs: b.runs });
        });
        total.steps += r.steps;
        total.runs += r.runs;
        if (r.steps + r.runs < HISTORY_BATCH) break;
      }
      return total;
    },
  });
}
