export type RetryPolicy = {
  maximumAttempts: number; // 0 = unlimited
  initialInterval: string;
  backoffCoefficient: number;
  maximumInterval: string;
};
export type RetryPreset = "padrao" | "longo";

export const RETRY_PRESETS: Record<RetryPreset, RetryPolicy> = {
  padrao: { maximumAttempts: 10, initialInterval: "1s", backoffCoefficient: 2, maximumInterval: "100s" },
  longo: { maximumAttempts: 300, initialInterval: "1s", backoffCoefficient: 2, maximumInterval: "60s" },
};

export function resolveRetry(r?: RetryPreset | Partial<RetryPolicy>): RetryPolicy {
  if (r === undefined) return { ...RETRY_PRESETS.padrao };
  if (typeof r === "string") return { ...RETRY_PRESETS[r] };
  return { ...RETRY_PRESETS.padrao, ...r };
}

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Parses "100ms" | "1s" | "5m" | "2h" | "7d" or a plain number of milliseconds. */
export function parseDuration(s: string | number): number {
  if (typeof s === "number") {
    if (!Number.isFinite(s) || s < 0) throw new Error(`Invalid duration: ${s}`);
    return s;
  }
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\s*$/.exec(s);
  if (!m) throw new Error(`Invalid duration: "${s}" (expected e.g. "100ms", "1s", "5m", "2h", "7d")`);
  return Math.round(Number(m[1]) * UNITS[m[2]!]!);
}

/** min(initial * coefficient^(attempt-1), max); attempt is 1-based. */
export function backoffMs(policy: RetryPolicy, attempt: number): number {
  const initial = parseDuration(policy.initialInterval);
  const max = parseDuration(policy.maximumInterval);
  return Math.min(initial * policy.backoffCoefficient ** (attempt - 1), max);
}
