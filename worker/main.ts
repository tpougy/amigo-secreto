// Processo principal do worker: o motor da instant-commands V3 (motor próprio; descobre os commands sozinho, sem webhook;
// estado durável no próprio Instant) com os três handlers e os crons (dois do app e o `ic-history-cleanup` embutido).
// Env: SORTEIO_SEGREDO, INSTANT_APP_ID, INSTANT_ADMIN_TOKEN, INSTANT_API_URI. Em produção,
// NODE_ENV=production (fora dela o motor reexecuta cada `run` duas vezes, para checar determinismo).
import { init } from "instant-commands/admin";
import schema from "@amigo/instant";
import { estatisticas, reprocessarExclusoes } from "./crons";
import { exclusaoConta } from "./handlers/exclusaoConta";
import { reabertura } from "./handlers/reabertura";
import { sorteio } from "./handlers/sorteio";
import { log } from "./nucleo/log";
import { validarSegredo } from "./nucleo/seed";

function exigir(nome: string): string {
  const v = process.env[nome];
  if (!v) {
    log("worker.config_ausente", { variavel: nome });
    process.exit(1);
  }
  return v;
}

// Segredo da seed do sorteio (ver nucleo/seed.ts). Sem ele, o worker não sobe: sortear com uma
// seed previsível exporia os pares.
let segredo: string;
try {
  segredo = validarSegredo(process.env.SORTEIO_SEGREDO);
} catch (e) {
  log("worker.segredo_invalido", { motivo: (e as Error).message });
  process.exit(1);
}

const db = init({
  appId: exigir("INSTANT_APP_ID"),
  adminToken: exigir("INSTANT_ADMIN_TOKEN"),
  apiURI: exigir("INSTANT_API_URI"),
  schema,
});

db.handle(sorteio({ segredo }));
db.handle(reabertura);
db.handle(exclusaoConta);
db.cron(estatisticas); // contador público da landing: de hora em hora e uma vez agora
db.cron(reprocessarExclusoes); // pedidos de exclusão `failed`, todo dia às 04:00

/** Eventos do motor no formato do `log` do worker. O motor só manda ids, contagens, códigos e classes. */
function logMotor(evento: string, campos: Record<string, unknown>) {
  const dados: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(campos)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") dados[k] = v;
    else if (Array.isArray(v)) dados[k] = v.join(",");
  }
  log(evento, dados);
}

// SIGTERM/SIGINT: o motor para de pegar trabalho, espera os commands em curso e sai com 0.
// `history`: limpeza embutida de icRuns encerrados e icSteps com mais de 30 dias, todo dia às 05:00
// (depois dos backups e da imagem da VPS), no fuso de São Paulo.
await db.startWorker({ log: logMotor, history: { timezone: "America/Sao_Paulo" } });
log("worker.iniciado", { pid: process.pid });
