// Cron schedule math (croner). The run lifecycle lives in the scheduler (creation,
// dedupe by deterministic id) and the executor (`executeCron`).
import { Cron } from "croner";

export type { CronRunRow, ScheduleRow } from "./store";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Look-back windows tried, smallest first, to find the latest missed slot cheaply. */
const LOOKBACK_MS = [HOUR, DAY, 32 * DAY, 400 * DAY];
/** Upper bound on slots walked in the unbounded fallback. */
const MAX_WALK = 1_000_000;

function pattern(schedule: string, timezone: string | undefined | null): Cron {
  // paused + no callback: croner arms no timer; it is used only for the math.
  return new Cron(schedule, { timezone: timezone ?? undefined, paused: true });
}

function nextOf(c: Cron, after: number): number | null {
  const d = c.nextRun(new Date(after));
  return d ? d.getTime() : null;
}

/** The first slot strictly after `after` (epoch ms). Throws on an invalid pattern or when there is none. */
export function nextRun(schedule: string, timezone: string | undefined, after: number): number {
  const t = nextOf(pattern(schedule, timezone), after);
  if (t === null) throw new Error(`instant-commands: cron "${schedule}" has no run after ${after}`);
  return t;
}

/**
 * The most recent slot in [from, now] (`from` is the stored, already due `nextRunAt`).
 * A worker that was down gets one run for this slot, not one per missed slot.
 * Returns `from` when the pattern yields no slot in the range.
 */
export function latestDue(schedule: string, timezone: string | undefined | null, from: number, now: number): number {
  const c = pattern(schedule, timezone);
  const walk = (start: number, limit: number): number | null => {
    let last: number | null = null;
    let t = nextOf(c, start - 1);
    for (let i = 0; t !== null && t <= now && i < limit; i++) {
      last = t;
      t = nextOf(c, t);
    }
    return last;
  };
  for (const w of LOOKBACK_MS) {
    const found = walk(Math.max(from, now - w), Number.POSITIVE_INFINITY);
    if (found !== null) return found;
    if (now - w <= from) break;
  }
  return walk(from, MAX_WALK) ?? from;
}
