// Guards the browser-safe entries: walking the static (runtime) import graph from the front and
// declaration layers must never reach Node built-ins, the admin SDK or the worker engine.
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const SRC = join(ROOT, "src");

const FORBIDDEN_FILES = ["src/engine/ids.ts", "src/engine/executor.ts", "src/engine/scheduler.ts", "src/engine/instant-store.ts"];
const BUILTINS = new Set(builtinModules);

function isForbiddenPackage(spec: string): boolean {
  return (
    spec.startsWith("node:") ||
    BUILTINS.has(spec) ||
    spec === "@instantdb/admin" ||
    spec.startsWith("@instantdb/admin/")
  );
}

/** Runtime import specifiers of a module: type-only imports/exports are erased by TypeScript. */
export function runtimeImports(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const out: string[] = [];
  const re = /(?:^|[;\n])\s*(import|export)\s+([^;]*?)\s*from\s*["']([^"']+)["']|(?:^|[;\n])\s*import\s*["']([^"']+)["']/g;
  for (const m of code.matchAll(re)) {
    if (m[4]) {
      out.push(m[4]);
      continue;
    }
    const clause = m[2]!.trim();
    if (clause.startsWith("type ") || clause.startsWith("type{")) continue;
    const braces = /^\{([\s\S]*)\}$/.exec(clause);
    if (braces) {
      const names = braces[1]!.split(",").map((x) => x.trim()).filter(Boolean);
      if (names.length > 0 && names.every((n) => n.startsWith("type "))) continue;
    }
    out.push(m[3]!);
  }
  return out;
}

function resolveRelative(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec);
  for (const c of [base, `${base}.ts`, `${base}.svelte.ts`, join(base, "index.ts")]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

/** Every problem reachable from `entry`, as "<chain> -> <offender>". */
function walk(entry: string): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  const stack: { file: string; chain: string[] }[] = [{ file: entry, chain: [relative(ROOT, entry)] }];
  while (stack.length) {
    const { file, chain } = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const rel = relative(ROOT, file);
    if (FORBIDDEN_FILES.includes(rel)) {
      problems.push(chain.join(" -> "));
      continue;
    }
    for (const spec of runtimeImports(readFileSync(file, "utf8"))) {
      if (spec.startsWith(".")) {
        const target = resolveRelative(file, spec);
        if (!target) throw new Error(`cannot resolve "${spec}" from ${rel}`);
        stack.push({ file: target, chain: [...chain, relative(ROOT, target)] });
      } else if (isForbiddenPackage(spec)) {
        problems.push([...chain, spec].join(" -> "));
      }
    }
  }
  return problems;
}

const sources = (dir: string) =>
  readdirSync(join(SRC, dir))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => join(SRC, dir, f));

const ENTRIES = [
  ...sources("front"),
  ...sources("define"),
  join(SRC, "schema.ts"), // "./schema"
  join(SRC, "perms.ts"), // "./perms"
  join(SRC, "front/core.ts"), // "./core"
  join(SRC, "front/svelte.svelte.ts"), // "./svelte"
];

test("front, define and the browser entries never reach node:*, @instantdb/admin or the worker engine", () => {
  const problems = [...new Set(ENTRIES.flatMap(walk))];
  expect(problems).toEqual([]);
});

test("the walker catches forbidden imports (self-check)", () => {
  expect(walk(join(SRC, "engine/scheduler.ts")).length).toBeGreaterThan(0);
  expect(walk(join(SRC, "admin/init.ts")).some((p) => p.endsWith("@instantdb/admin"))).toBe(true);
  expect(runtimeImports(`import type { A } from "node:fs";\nimport { type B } from "@instantdb/admin";\nexport type { C } from "x";`)).toEqual([]);
  expect(runtimeImports(`import { type B, c } from "@instantdb/admin";\nimport "node:fs";\nexport { d } from "./e";`)).toEqual([
    "@instantdb/admin",
    "node:fs",
    "./e",
  ]);
});
