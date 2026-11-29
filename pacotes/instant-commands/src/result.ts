import type { StandardSchemaV1 } from "@standard-schema/spec";
import { CommandDefinitionError } from "./errors";

export function isStandardSchema(x: unknown): x is StandardSchemaV1 {
  return (
    (typeof x === "object" || typeof x === "function") &&
    x !== null &&
    "~standard" in x &&
    typeof (x as { "~standard": unknown })["~standard"] === "object" &&
    (x as { "~standard": object })["~standard"] !== null &&
    typeof (x as { "~standard": { validate?: unknown } })["~standard"].validate === "function"
  );
}

export type ResultIssue = { message: string; path?: readonly unknown[] };

/**
 * Validates synchronously against the command's `result` when it is a Standard Schema; `i.json<T>()`
 * and no `result` pass unchecked. `commandName` names the command in a definition error.
 */
export function validateResult(
  commandName: string,
  result: unknown,
  value: unknown,
): { ok: true; value: unknown } | { ok: false; issues: readonly ResultIssue[] } {
  if (!isStandardSchema(result)) return { ok: true, value };
  const out = result["~standard"].validate(value);
  if (out instanceof Promise) {
    throw new CommandDefinitionError(commandName, ["result schema must validate synchronously"]);
  }
  if (out.issues) {
    return {
      ok: false,
      issues: out.issues.map((x) => ({
        message: x.message,
        path: x.path?.map((p) => (typeof p === "object" && p !== null ? p.key : p)),
      })),
    };
  }
  return { ok: true, value: out.value };
}
