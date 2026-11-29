// The Svelte adapter, compiled with svelte/compiler (Bun cannot run runes) and run on Svelte's client runtime.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { compileModule } from "svelte/compiler";
import { sortear } from "../../testes/v2/app/schema";

// Svelte's client runtime (untyped internal module; the compiled adapter imports the same one).
const RUNTIME: string = "svelte/internal/client";
let rt: {
  effect_root(fn: () => void): () => void;
  render_effect(fn: () => void): void;
  flush(): void;
  state<T>(v: T): unknown;
  get<T>(s: unknown): T;
  set<T>(s: unknown, v: T): void;
};
const g = globalThis as { __fakeSvelteDb?: unknown };
let dir: string;
let adapter: { init(config: unknown): any };

/** A fake `@instantdb/svelte` db over a fake core that records query subscriptions. */
function fakeDb(extra: Record<string, unknown> = {}) {
  const subs: ((r: unknown) => void)[] & { queries?: unknown[] } = [];
  const queries: unknown[] = [];
  subs.queries = queries;
  const core = {
    _reactor: { status: "authenticated" },
    transact: async () => ({ status: "synced" }),
    subscribeQuery(q: unknown, cb: (r: unknown) => void) {
      subs.push(cb);
      queries.push(q);
      return () => {
        const i = subs.indexOf(cb);
        subs.splice(i, 1);
        queries.splice(i, 1);
      };
    },
  };
  g.__fakeSvelteDb = { core, useQuery() {}, ...extra };
  return subs;
}

beforeAll(async () => {
  rt = await import(RUNTIME);
  const src = await Bun.file(join(import.meta.dir, "svelte.svelte.ts")).text();
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(src);
  const out = compileModule(js, { filename: "svelte.svelte.js", generate: "client" });
  expect(out.warnings).toEqual([]);
  dir = mkdtempSync(join(tmpdir(), "ic-svelte-"));
  writeFileSync(join(dir, "fake-svelte.js"), "export function init() { return globalThis.__fakeSvelteDb; }");
  const code = out.js.code
    .replace("'svelte/internal/client'", JSON.stringify(Bun.resolveSync(RUNTIME, import.meta.dir)))
    .replace('"./store"', JSON.stringify(join(import.meta.dir, "store.ts")))
    .replace('"@instantdb/svelte"', JSON.stringify(join(dir, "fake-svelte.js")))
    // The browser entry of "svelte" (Bun would pick the server one), sharing the runtime above.
    .replace('from "svelte"', `from ${JSON.stringify(join(dirname(Bun.resolveSync("svelte/package.json", import.meta.dir)), "src/index-client.js"))}`);
  writeFileSync(join(dir, "adapter.js"), code);
  adapter = await import(join(dir, "adapter.js"));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("svelte adapter", () => {
  test("useCommand exposes reactive getters and cleans up with its effect", () => {
    const subs = fakeDb();
    const db = adapter.init({ appId: "x", schema: { commands: { sortear } } });
    let cmd: any;
    const seen: unknown[] = [];
    const destroy = rt.effect_root(() => {
      cmd = db.useCommand("sortear", { latest: { grupo: "g1" } });
      rt.render_effect(() => void seen.push(cmd.status));
    });
    rt.flush();
    expect(typeof cmd).toBe("function");
    expect(cmd.canSend).toBe(true);
    subs[0]!({ data: { sorteios: [{ id: "s1", status: "running", phase: "pares" }] } });
    rt.flush();
    expect(seen).toEqual([null, "running"]);
    expect([cmd.id, cmd.running, cmd.phase, cmd.canSend]).toEqual(["s1", true, "pares", false]);
    destroy();
    expect(subs).toHaveLength(0);
  });

  test("a latest getter re-targets when its reactive scope changes (undefined → a → b)", () => {
    const subs = fakeDb();
    const db = adapter.init({ appId: "x", schema: { commands: { sortear } } });
    const grupo = rt.state<string | undefined>(undefined);
    let cmd: any;
    const destroy = rt.effect_root(() => {
      cmd = db.useCommand("sortear", { latest: () => ({ grupo: rt.get(grupo) }) });
    });
    // Nothing is subscribed until the effects run (so SSR, where they never run, leaks nothing).
    expect(subs).toHaveLength(0);
    rt.flush();
    expect(subs).toHaveLength(0);
    expect(cmd.id).toBeNull();
    const q = (g: string) => ({ sorteios: { $: { where: { "grupo.id": g }, order: { createdAt: "desc" }, limit: 1 } } });
    rt.set(grupo, "a");
    rt.flush();
    expect(subs.queries).toEqual([q("a")]);
    subs[0]!({ data: { sorteios: [{ id: "sa", status: "running" }] } });
    rt.flush();
    expect([cmd.id, cmd.running]).toEqual(["sa", true]);
    rt.set(grupo, "b");
    rt.flush();
    expect(subs.queries).toEqual([q("b")]);
    expect([cmd.id, cmd.canSend]).toEqual([null, true]);
    subs[0]!({ data: { sorteios: [{ id: "sb", status: "done", result: { pares: 3 } }] } });
    rt.flush();
    expect([cmd.id, cmd.done, cmd.result]).toEqual(["sb", true, { pares: 3 }]);
    destroy();
    expect(subs).toHaveLength(0);
  });

  test("calling it sends (and never throws)", async () => {
    fakeDb();
    const db = adapter.init({ appId: "x", schema: { commands: { sortear } } });
    let cmd: any;
    const destroy = rt.effect_root(() => (cmd = db.useCommand("sortear")));
    await cmd({ rodada: "x" });
    expect(cmd.rejected.code).toBe("invalid");
    destroy();
  });

  test("throws if useCommand already exists on db", () => {
    fakeDb({ useCommand: () => 1 });
    expect(() => adapter.init({ appId: "x", schema: { commands: { sortear } } })).toThrow(
      'instant-commands: "useCommand" already exists on db',
    );
  });

  test("an unknown command name throws", () => {
    fakeDb();
    const db = adapter.init({ appId: "x", schema: { commands: { sortear } } });
    const destroy = rt.effect_root(() => {
      expect(() => db.useCommand("inexistente")).toThrow('unknown command "inexistente"');
    });
    destroy();
  });
});
