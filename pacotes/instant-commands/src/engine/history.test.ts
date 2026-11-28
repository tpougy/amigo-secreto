import { expect, test } from "bun:test";
import { StepHistory } from "./history";
import type { StepRow } from "./store";

const row = (name: string, extra: Partial<StepRow> = {}): StepRow => ({
  id: name, key: `r:${name}`, runKey: "r", owner: "o", name, output: null, createdAt: 0, ...extra,
});

test("resolveName suffixes repeated names", () => {
  const h = new StepHistory([]);
  expect([h.resolveName("a"), h.resolveName("a"), h.resolveName("a")]).toEqual(["a", "a:1", "a:2"]);
});

test("cached finds persisted rows", () => {
  const h = new StepHistory([row("a"), row("a:1", { output: 7 })]);
  expect(h.cached("a:1")?.output).toBe(7);
  expect(h.cached("zzz")).toBeUndefined();
});

test("$end is reserved and exposed via end()", () => {
  const h = new StepHistory([row("$end", { outcome: { status: "done" } })]);
  expect(() => h.resolveName("$end")).toThrow();
  expect(() => h.resolveName("$other")).toThrow();
  expect(h.end()?.name).toBe("$end");
  expect(new StepHistory([]).end()).toBeUndefined();
});
