// Boot do worker: sem SORTEIO_SEGREDO válido, log claro e saída 1 antes de tocar no Instant; com
// tudo configurado (app de TESTE), sobe o motor V3 e para limpo com SIGTERM.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { adminTeste, apagarEmLotes, limparOrfaos } from "@amigo/instant/teste";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(90_000);

const MAIN = join(import.meta.dir, "main.ts");
const SEGREDO_OK = "s".repeat(64);

function ambiente(extra: Record<string, string>) {
  return { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...extra };
}

/** cwd vazio: o Bun não carrega nenhum arquivo de variáveis. */
const cwdVazio = () => mkdtempSync(join(tmpdir(), "worker-main-"));

function rodar(env: Record<string, string>) {
  const r = Bun.spawnSync([process.execPath, MAIN], { env: ambiente(env), cwd: cwdVazio(), stdout: "pipe", stderr: "pipe" });
  return { codigo: r.exitCode, saida: r.stdout.toString() + r.stderr.toString() };
}

describe("worker/main.ts", () => {
  // O boot com o app de teste roda o cron `atualizar-estatisticas` (runOnStart): uma linha de
  // `icRuns` e os passos dela. Saem no fim, passe ou falhe. `icSchedules` (configuração, id fixo por
  // cron) e o registro real de `estatisticas` (id fixo) não acumulam e ficam.
  let inicio: number | undefined;
  afterAll(async () => {
    if (inicio === undefined) return;
    const a = adminTeste();
    // `createdAt` de `icRuns` não é indexado (o Instant recusa `$gte` sem índice): filtra aqui.
    const { icRuns } = await a.query({ icRuns: {} });
    await apagarEmLotes("icRuns", icRuns.filter((r) => r.createdAt >= inicio!).map((r) => r.id));
    await limparOrfaos();
  });

  test("sem SORTEIO_SEGREDO: sai com código 1 e log worker.segredo_invalido", () => {
    const r = rodar({});
    expect(r.codigo).toBe(1);
    expect(r.saida).toContain('"evento":"worker.segredo_invalido"');
    expect(r.saida).toContain("SORTEIO_SEGREDO ausente");
  });

  test("SORTEIO_SEGREDO curto: recusa subir sem ecoar o valor", () => {
    const r = rodar({ SORTEIO_SEGREDO: "curto-demais-123" });
    expect(r.codigo).toBe(1);
    expect(r.saida).toContain("SORTEIO_SEGREDO curto");
    expect(r.saida).not.toContain("curto-demais-123");
  });

  test("sem credenciais do Instant: sai com código 1 e log worker.config_ausente", () => {
    const r = rodar({ SORTEIO_SEGREDO: SEGREDO_OK });
    expect(r.codigo).toBe(1);
    expect(r.saida).toContain('"evento":"worker.config_ausente"');
    expect(r.saida).toContain('"variavel":"INSTANT_APP_ID"');
  });

  test("com tudo (app de teste): sobe o motor e para com SIGTERM", async () => {
    inicio = Date.now();
    const p = Bun.spawn([process.execPath, MAIN], {
      env: ambiente({
        SORTEIO_SEGREDO: SEGREDO_OK,
        INSTANT_APP_ID: process.env.INSTANT_TEST_APP_ID!,
        INSTANT_ADMIN_TOKEN: process.env.INSTANT_TEST_ADMIN_TOKEN!,
        INSTANT_API_URI: process.env.INSTANT_API_URI!,
      }),
      cwd: cwdVazio(),
      stdout: "pipe",
      stderr: "pipe",
    });
    let saida = "";
    const ler = async (s: ReadableStream<Uint8Array>) => {
      const dec = new TextDecoder();
      for await (const c of s) saida += dec.decode(c, { stream: true });
    };
    const leitura = Promise.all([ler(p.stdout), ler(p.stderr)]);
    const limite = Date.now() + 60_000;
    while (!saida.includes("ic.worker.started") && p.exitCode === null && Date.now() < limite) {
      await Bun.sleep(200);
    }
    expect(saida).toContain('"evento":"ic.worker.started"');
    expect(saida).toContain('"crons":3');
    p.kill("SIGTERM");
    const codigo = await p.exited;
    await leitura;
    expect(codigo).toBe(0);
    expect(saida).toContain('"evento":"ic.worker.stopped"');
  });
});
