import { describe, expect, test } from "bun:test";
import { InstantAPIError } from "@instantdb/admin";
import { classifyInstantError } from "./instant-store";
import { StoreExistsError, StoreMissingError, StoreRejectedError, StoreTransientError, StoreUniqueError } from "./store";

const api = (status: number, type: string, message = "") => new InstantAPIError({ status, body: { type, message } as any });

describe("classifyInstantError", () => {
  test("maps server refusals to the Store classes, without copying the message", () => {
    const exists = classifyInstantError(api(400, "validation-failed", "Validation failed for tx-step: Creating entities that exist: x"));
    expect(exists).toBeInstanceOf(StoreExistsError);
    expect(exists.message).not.toContain(": x");
    expect(classifyInstantError(api(400, "validation-failed", "Updating entities that don't exist: x"))).toBeInstanceOf(StoreMissingError);
    expect(classifyInstantError(api(400, "record-not-unique", "Record not unique"))).toBeInstanceOf(StoreUniqueError);
    expect(classifyInstantError(api(400, "validation-failed", "Missing required attribute"))).toBeInstanceOf(StoreRejectedError);
    expect(classifyInstantError(api(403, "permission-denied"))).toBeInstanceOf(StoreRejectedError);
  });

  test("network, 5xx, 408 and 429 are transient; Store errors pass through", () => {
    for (const e of [new TypeError("fetch failed"), api(500, "x"), api(502, "x"), api(408, "x"), api(429, "rate-limited"), "weird"]) {
      expect(classifyInstantError(e)).toBeInstanceOf(StoreTransientError);
    }
    const u = new StoreUniqueError("x");
    expect(classifyInstantError(u)).toBe(u);
  });
});
