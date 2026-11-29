// O build do navegador não pode levar código do worker: o admin/motor do instant-commands, o
// `@instantdb/admin` nem o nome do segredo do sorteio. Roda `vite build`
// com source maps (só para ler a lista de módulos de cada chunk) e apaga os .map no fim.
import { expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const APP = resolve(import.meta.dir, "../..");
const CLIENTE = join(APP, ".svelte-kit/output/client");
const SAIDA = join(APP, "build");

/** Módulos que nunca podem entrar no bundle (caminhos dos `sources` dos source maps). */
const MODULOS_PROIBIDOS = [
  /instant-commands\/(src|dist)\/admin\//,
  // `engine/retry` é puro (as declarações validam durações com ele); o resto do motor não entra.
  // `src/` era a cópia de workspace; `dist/` é o pacote do npm.
  /instant-commands\/(src|dist)\/engine\/(?!retry\.(ts|js)$)/,
  /@instantdb\/admin\//,
];
/** Textos que nunca podem aparecer no JS servido. */
const TEXTOS_PROIBIDOS = ["SORTEIO_SEGREDO", "@instantdb/admin", "instant-commands/src/admin", "instant-commands/dist/admin"];

function arquivos(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? arquivos(p) : [p];
  });
}

function apagarMaps(dir: string) {
  try {
    for (const f of arquivos(dir)) if (f.endsWith(".map")) rmSync(f);
  } catch {
    // diretório ausente: nada a apagar
  }
}

test("o build do cliente não contém admin/motor do instant-commands, @instantdb/admin nem SORTEIO_SEGREDO", () => {
  const build = Bun.spawnSync([process.execPath, "--bun", "vite", "build", "--sourcemap"], {
    cwd: APP,
    env: { ...process.env, NODE_ENV: "production" },
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    expect(build.exitCode, build.stderr.toString()).toBe(0);
    const todos = arquivos(CLIENTE);
    const maps = todos.filter((f) => f.endsWith(".js.map"));
    const js = todos.filter((f) => f.endsWith(".js"));
    expect(maps.length).toBeGreaterThan(0);

    const fontes = maps.flatMap((m) => (JSON.parse(readFileSync(m, "utf8")) as { sources: string[] }).sources);
    // Controle: o front do instant-commands está lá (a lista de módulos é a do app de verdade).
    expect(fontes.some((f) => /instant-commands\/(src|dist)\/front\//.test(f))).toBe(true);
    expect(fontes.filter((f) => MODULOS_PROIBIDOS.some((re) => re.test(f)))).toEqual([]);

    const achados = js.flatMap((f) => {
      const texto = readFileSync(f, "utf8");
      return TEXTOS_PROIBIDOS.filter((t) => texto.includes(t)).map((t) => `${f.slice(CLIENTE.length)}: ${t}`);
    });
    expect(achados).toEqual([]);
  } finally {
    apagarMaps(CLIENTE);
    apagarMaps(SAIDA);
  }
}, 180_000);
