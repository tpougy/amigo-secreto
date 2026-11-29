import { expect, test } from "bun:test";
import { RETRY_PRESETS, backoffMs, parseDuration, resolveRetry } from "./retry";

test("backoff grows and is capped", () => {
  expect(backoffMs(RETRY_PRESETS.long, 1)).toBe(1000);
  expect(backoffMs(RETRY_PRESETS.long, 3)).toBe(4000);
  expect(backoffMs(RETRY_PRESETS.long, 7)).toBe(60_000);
});

test("parseDuration", () => {
  expect(parseDuration("7d")).toBe(604_800_000);
  expect(parseDuration("100ms")).toBe(100);
  expect(parseDuration("5m")).toBe(300_000);
  expect(parseDuration("2h")).toBe(7_200_000);
  expect(parseDuration("1s")).toBe(1000);
  expect(parseDuration(250)).toBe(250);
  expect(() => parseDuration("abc")).toThrow();
  expect(() => parseDuration("5x")).toThrow();
});

test("resolveRetry", () => {
  expect(resolveRetry("default").maximumAttempts).toBe(10);
  expect(resolveRetry(undefined)).toEqual(RETRY_PRESETS.default);
  expect(resolveRetry("long").maximumAttempts).toBe(300);
  expect(resolveRetry({ maximumAttempts: 3 })).toEqual({ ...RETRY_PRESETS.default, maximumAttempts: 3 });
});

test("resolveRetry validates presets and intervals (R11)", () => {
  expect(() => resolveRetry("rapido" as any)).toThrow(/preset/);
  expect(() => resolveRetry({ initialInterval: "1sec" })).toThrow(/initialInterval/);
  expect(() => resolveRetry({ maximumInterval: "x" })).toThrow(/maximumInterval/);
  expect(() => resolveRetry({ backoffCoefficient: 0 })).toThrow(/backoffCoefficient/);
  expect(() => resolveRetry({ backoffCoefficient: -1 })).toThrow(/backoffCoefficient/);
  expect(() => resolveRetry({ backoffCoefficient: Number.NaN })).toThrow(/backoffCoefficient/);
  expect(() => resolveRetry({ maximumAttempts: -1 })).toThrow(/maximumAttempts/);
  expect(() => resolveRetry({ maximumAttempts: 1.5 })).toThrow(/maximumAttempts/);
  expect(() => resolveRetry({ unknownKey: 1 } as any)).toThrow(/unknownKey/);
  // An explicit undefined keeps the default.
  expect(resolveRetry({ initialInterval: undefined })).toEqual(RETRY_PRESETS.default);
  expect(resolveRetry({ maximumAttempts: 0 }).maximumAttempts).toBe(0);
});

test("backoffMs treats attempt < 1 as the first attempt", () => {
  expect(backoffMs(RETRY_PRESETS.default, 0)).toBe(1000);
  expect(backoffMs(RETRY_PRESETS.default, -3)).toBe(1000);
});
