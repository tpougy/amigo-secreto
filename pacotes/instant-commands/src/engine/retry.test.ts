import { expect, test } from "bun:test";
import { RETRY_PRESETS, backoffMs, parseDuration, resolveRetry } from "./retry";

test("backoff grows and is capped", () => {
  expect(backoffMs(RETRY_PRESETS.longo, 1)).toBe(1000);
  expect(backoffMs(RETRY_PRESETS.longo, 3)).toBe(4000);
  expect(backoffMs(RETRY_PRESETS.longo, 7)).toBe(60_000);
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
  expect(resolveRetry("padrao").maximumAttempts).toBe(10);
  expect(resolveRetry(undefined)).toEqual(RETRY_PRESETS.padrao);
  expect(resolveRetry("longo").maximumAttempts).toBe(300);
  expect(resolveRetry({ maximumAttempts: 3 })).toEqual({ ...RETRY_PRESETS.padrao, maximumAttempts: 3 });
});
