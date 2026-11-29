export type RetryPolicy = {
  maximumAttempts: number; // 0 = unlimited
  initialInterval: string;
  backoffCoefficient: number;
  maximumInterval: string;
};
export type RetryPreset = "default" | "long";

export const RETRY_PRESETS: Record<RetryPreset, RetryPolicy> = {
  default: { maximumAttempts: 10, initialInterval: "1s", backoffCoefficient: 2, maximumInterval: "100s" },
  long: { maximumAttempts: 300, initialInterval: "1s", backoffCoefficient: 2, maximumInterval: "60s" },
};

const POLICY_KEYS = ["maximumAttempts", "initialInterval", "backoffCoefficient", "maximumInterval"] as const;

/**
 * The policy for a preset name or a partial override of `default` (explicit `undefined` keeps the
 * default). Throws on an unknown preset or key, an unparsable interval, a non-positive coefficient
 * or a negative/non-integer `maximumAttempts`, so `handler()`/`cron()` fail when declared (R11).
 */
export function resolveRetry(r?: RetryPreset | Partial<RetryPolicy>): RetryPolicy {
  if (r === undefined) return { ...RETRY_PRESETS.default };
  if (typeof r === "string") {
    if (!Object.hasOwn(RETRY_PRESETS, r)) {
      throw new Error(`unknown preset "${r}" (expected ${Object.keys(RETRY_PRESETS).join(" or ")})`);
    }
    return { ...RETRY_PRESETS[r] };
  }
  if (typeof r !== "object" || r === null) throw new Error("must be a preset name or a policy object");
  const policy: RetryPolicy = { ...RETRY_PRESETS.default };
  for (const [k, v] of Object.entries(r)) {
    if (!(POLICY_KEYS as readonly string[]).includes(k)) throw new Error(`unknown key "${k}"`);
    if (v !== undefined) (policy as Record<string, unknown>)[k] = v;
  }
  validatePolicy(policy);
  return policy;
}

function validatePolicy(p: RetryPolicy): void {
  const { maximumAttempts: n, backoffCoefficient: c } = p;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0) {
    throw new Error(`maximumAttempts must be an integer >= 0 (0 = unlimited)`);
  }
  if (typeof c !== "number" || !Number.isFinite(c) || c <= 0) throw new Error(`backoffCoefficient must be a number > 0`);
  for (const k of ["initialInterval", "maximumInterval"] as const) {
    try {
      parseDuration(p[k]);
    } catch (e) {
      throw new Error(`${k}: ${(e as Error).message}`);
    }
  }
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

/** min(initial * coefficient^(attempt-1), max); attempt is 1-based (anything below 1 counts as 1). */
export function backoffMs(policy: RetryPolicy, attempt: number): number {
  attempt = Math.max(1, attempt);
  const initial = parseDuration(policy.initialInterval);
  const max = parseDuration(policy.maximumInterval);
  return Math.min(initial * policy.backoffCoefficient ** (attempt - 1), max);
}
