// Limpa os apps Instant de TESTE e de DESENVOLVIMENTO do amigo-secreto (nunca o de produção).
//
// Uso (da raiz; o script do package.json carrega as credenciais):
//   bun run limpar-apps-teste <teste|dev>            # só mostra (padrão: nada é apagado)
//   bun run limpar-apps-teste <teste|dev> --dry-run  # idem, explícito
//   bun run limpar-apps-teste <teste|dev> --apagar   # apaga o que o plano marca como "sai"
//
// O plano (o que sai e o que fica) é decidido por namespace, em `planoDe`. Não mexe em schema nem
// em regras. Usuários saem com `auth.deleteUser`, que leva os refresh tokens junto; arquivos, com
// `storage.delete`; o resto, com `delete` em lotes. Imprime só contagens e nomes de configuração
// (crons), nunca e-mails, tokens ou dados de pessoas.
import { init } from "@instantdb/admin";
import schema from "@amigo/instant";
import { ESTATISTICAS_ID } from "@amigo/dominio";
import { estatisticas, reprocessarExclusoes } from "../worker/crons";

/** Crons que o worker registra hoje (worker/main.ts) mais o embutido da biblioteca. */
const CRONS_ATUAIS = new Set([estatisticas.name, reprocessarExclusoes.name, "ic-history-cleanup"]);

const ALVOS = {
  teste: { app: "INSTANT_TEST_APP_ID", token: "INSTANT_TEST_ADMIN_TOKEN" },
  dev: { app: "INSTANT_DEV_APP_ID", token: "INSTANT_DEV_ADMIN_TOKEN" },
} as const;
type Alvo = keyof typeof ALVOS;

const LOTE = 100;

function uso(msg?: string): never {
  if (msg) console.error(msg);
  console.error("uso: bun run limpar-apps-teste <teste|dev> [--dry-run | --apagar]");
  process.exit(2);
}

/** O que fazer com cada registro de um namespace. `fica` = motivo para manter (ou null = sai). */
export type Regra = (registro: Record<string, unknown>) => string | null;

/**
 * Plano por namespace. Nos dois apps:
 * - `icSchedules`: configuração dos crons, sincronizada pelo `startWorker` (id derivado do nome); fica a
 *   de cada cron atual. A de um cron que não existe mais (ex.: `limpar-historico`, da época do
 *   OpenWorkflow) é sobra.
 * - `icWorker`: trava de um worker no ar; se existir, o script recusa rodar (ver `main`).
 * - `estatisticas`: o registro real (`ESTATISTICAS_ID`) é a semente do contador; fica. Outros ids são
 *   sobras dos testes (cada teste usa um id próprio e o apaga).
 * No app de teste, todo o resto é sobra de teste. No de dev, só o histórico do motor (`icRuns`,
 * `icSteps`) sai; dados que alguém criou usando o app local ficam.
 */
export function planoDe(alvo: Alvo, ns: string): Regra {
  if (ns === "icSchedules")
    return (r) => (CRONS_ATUAIS.has(String(r.name)) ? "configuração de um cron atual (o worker sincroniza no boot)" : null);
  if (ns === "estatisticas")
    return (r) => (r.id === ESTATISTICAS_ID ? "registro real do contador (semente)" : null);
  if (alvo === "teste") return () => null;
  if (ns === "icRuns" || ns === "icSteps") return () => null;
  return () => "app de desenvolvimento: só o histórico do motor sai";
}

function namespaces(): string[] {
  return [...Object.keys(schema.entities).filter((n) => !n.startsWith("$")), "$files", "$users"];
}

async function main() {
  const [alvoArg, ...flags] = process.argv.slice(2);
  if (!alvoArg || !(alvoArg in ALVOS)) uso(`alvo inválido: ${alvoArg ?? "(nenhum)"}`);
  const alvo = alvoArg as Alvo;
  for (const f of flags) if (f !== "--dry-run" && f !== "--apagar") uso(`opção desconhecida: ${f}`);
  if (flags.includes("--dry-run") && flags.includes("--apagar")) uso("use --dry-run ou --apagar, não os dois");
  const apagar = flags.includes("--apagar");

  const appId = process.env[ALVOS[alvo].app];
  const adminToken = process.env[ALVOS[alvo].token];
  const apiURI = process.env.INSTANT_API_URI;
  if (!appId || !adminToken || !apiURI) uso(`faltam ${ALVOS[alvo].app}, ${ALVOS[alvo].token} ou INSTANT_API_URI`);
  // Produção nunca: nem por engano de variável.
  if (appId === process.env.INSTANT_APP_ID || adminToken === process.env.INSTANT_ADMIN_TOKEN) {
    console.error(`recusado: as credenciais de "${alvo}" são as do app de produção`);
    process.exit(1);
  }

  const db = init({ appId, adminToken, apiURI, schema });
  const consultar = async (ns: string) =>
    ((await db.query({ [ns]: {} } as never)) as Record<string, Record<string, unknown>[]>)[ns] ?? [];

  const { icWorker } = (await db.query({ icWorker: {} } as never)) as { icWorker: unknown[] };
  if (icWorker.length > 0 && apagar) {
    console.error("recusado: há um worker no ar neste app (icWorker). Pare-o antes de limpar.");
    process.exit(1);
  }

  console.log(`app: ${alvo} (${apagar ? "APAGANDO" : "só listando; nada é apagado"})`);
  console.log("namespace            total   sai  fica  motivo de ficar");
  const saem: Record<string, Record<string, unknown>[]> = {};
  for (const ns of namespaces()) {
    const registros = await consultar(ns);
    if (registros.length === 0) continue;
    const regra = ns === "icWorker" ? () => "worker no ar" : planoDe(alvo, ns);
    const motivos = new Map<string, number>();
    saem[ns] = [];
    for (const r of registros) {
      const m = regra(r);
      if (m === null) saem[ns]!.push(r);
      else motivos.set(m, (motivos.get(m) ?? 0) + 1);
    }
    const fica = registros.length - saem[ns]!.length;
    const motivo = [...motivos.keys()].join("; ");
    console.log(
      `${ns.padEnd(20)} ${String(registros.length).padStart(5)} ${String(saem[ns]!.length).padStart(5)} ${String(fica).padStart(5)}  ${motivo}`,
    );
    if (ns === "icSchedules") {
      for (const r of registros) {
        const sai = saem[ns]!.includes(r) ? "sai " : "fica";
        console.log(`${"".padEnd(36)}${sai} cron ${String(r.name)}`);
      }
    }
  }

  if (!apagar) {
    console.log("\nNada foi apagado. Para apagar o que está na coluna \"sai\": --apagar");
    return;
  }

  // Ordem: dados do app, depois arquivos, depois usuários (o `deleteUser` leva os refresh tokens).
  const ordem = Object.keys(saem).sort((a, b) => peso(a) - peso(b));
  for (const ns of ordem) {
    const lista = saem[ns]!;
    if (lista.length === 0) continue;
    if (ns === "$users") {
      for (const u of lista) await db.auth.deleteUser({ id: String(u.id) });
    } else if (ns === "$files") {
      for (const f of lista) await db.storage.delete(String(f.path));
    } else {
      for (let i = 0; i < lista.length; i += LOTE) {
        const tx = (db.tx as Record<string, Record<string, { delete(): unknown }>>)[ns]!;
        await db.transact(lista.slice(i, i + LOTE).map((r) => tx[String(r.id)]!.delete()) as never);
      }
    }
    console.log(`apagados: ${ns} ${lista.length}`);
  }
  console.log("ok");
}

function peso(ns: string): number {
  return ns === "$users" ? 2 : ns === "$files" ? 1 : 0;
}

if (import.meta.main) await main();
