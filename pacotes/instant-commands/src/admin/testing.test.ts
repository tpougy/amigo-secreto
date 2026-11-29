import { describe, expect, test } from "bun:test";
import { i } from "@instantdb/core";
import { command } from "../define/command";
import { MemoryStore } from "../engine/memory-store";
import { handler, type Passo } from "./handler";
import { runCommand } from "./testing";

const pedir = command({
  entity: "pedidos",
  args: { n: i.number() },
  allow: { create: "true", view: "true" },
  result: i.json<{ dobro: number }>(),
  errors: { NEGATIVO: "Negativo." },
  defaultErrorMessage: "Falhou.",
});

const CHUNK = { chunk: "gravar" };

function carregar(s: Passo<typeof pedir>, n: number) {
  if (n < 0) return s.fail("NEGATIVO");
  return { n };
}

function gravar(s: Passo<typeof pedir>, c: { n: number }) {
  return s.done([CHUNK], { dobro: c.n * 2 });
}

const exemplo = handler(pedir, {
  retry: { maximumAttempts: 3, initialInterval: "1h" },
  steps: { carregar, gravar },
  async run(ctx, { n }) {
    const c = await ctx.steps.carregar(n);
    ctx.progress("gravando");
    return ctx.steps.gravar(c);
  },
});

describe("runCommand", () => {
  test("runs the example handler to done in memory", async () => {
    const { outcome, store } = await runCommand(exemplo, { n: 2 });
    expect(outcome).toEqual({ kind: "done", result: { dobro: 4 } });
    expect(store.businessLog).toEqual([CHUNK]);
    const rows = [...store.commands.values()];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entity: "pedidos", status: "done", args: { n: 2 } });
  });

  test("a lost response on the done still ends done, with the business chunk applied once", async () => {
    const { outcome, store } = await runCommand(exemplo, { n: 3 }, {
      faults: [{ kind: "loseResponse", when: (ops) => ops.some((o) => o.op === "business") }],
    });
    expect(outcome).toEqual({ kind: "done", result: { dobro: 6 } });
    expect(store.businessLog.length).toBe(1);
  });

  test("fail(code) ends failed with that code", async () => {
    const { outcome, store } = await runCommand(exemplo, { n: -1 });
    expect(outcome).toEqual({ kind: "failed", code: "NEGATIVO" });
    expect(store.businessLog).toEqual([]);
  });

  test("retries run through on a virtual clock (no real waiting)", async () => {
    const t0 = Date.now();
    const { outcome, store } = await runCommand(exemplo, { n: 1 }, { faults: [{ kind: "transient", times: 2 }] });
    expect(outcome).toEqual({ kind: "done", result: { dobro: 2 } });
    expect(store.businessLog).toEqual([CHUNK]);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  test("uses the given store and passes db to the steps", async () => {
    const store = new MemoryStore();
    const seen: unknown[] = [];
    const comDb = handler(pedir, {
      steps: { ler: (s: Passo<typeof pedir>) => (seen.push(s.db), 1) },
      async run(ctx) {
        await ctx.steps.ler();
        return { dobro: 0 };
      },
    });
    const db = { fake: true };
    const r = await runCommand(comDb, { n: 0 }, { store, db });
    expect(r.store).toBe(store);
    expect(r.outcome).toEqual({ kind: "done", result: { dobro: 0 } });
    expect(seen[0]).toBe(db);
  });

  test("args are typed from the declaration", async () => {
    // @ts-expect-error `n` is a number
    const run = () => runCommand(exemplo, { n: "x" });
    void run;
  });
});
