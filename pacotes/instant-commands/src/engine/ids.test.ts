import { describe, expect, test } from "bun:test";
import { cronRunId, runKeyFor, scheduledId, stepId, uuidv5 } from "./ids";

describe("uuidv5", () => {
  test("is stable and distinct per name", () => {
    expect(uuidv5("a")).toBe(uuidv5("a"));
    expect(uuidv5("a")).not.toBe(uuidv5("b"));
  });
  test("matches the v5 format", () => {
    expect(uuidv5("a")).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
  test("matches the RFC DNS-namespace vector", () => {
    expect(uuidv5("hello", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")).toBe(
      "9342d47a-1bab-5709-9869-c840b2eac501",
    );
  });
});

describe("derived ids", () => {
  test("runKeyFor varies by entity, id and createdAt", () => {
    expect(runKeyFor("sorteios", "x", 1)).not.toBe(runKeyFor("sorteios", "x", 2));
    expect(runKeyFor("sorteios", "x", 1)).not.toBe(runKeyFor("reaberturas", "x", 1));
    expect(runKeyFor("sorteios", "x", 1)).toBe(uuidv5("sorteios:x:1"));
  });
  test("stepId, cronRunId and scheduledId use their documented names", () => {
    expect(stepId("rk", "n")).toBe(uuidv5("rk:n"));
    expect(cronRunId("c", 5)).toBe(uuidv5("cron:c:5"));
    expect(scheduledId("rk", "k")).toBe(uuidv5("sched:rk:k"));
  });
});
