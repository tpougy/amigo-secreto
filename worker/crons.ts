// Os crons do worker (instant-commands V3, motor próprio). Cada execução é uma linha de `icRuns`; os passos
// concluídos ficam em `icSteps`.
// A limpeza do histórico do motor (`icRuns`/`icSteps`) é o cron embutido `ic-history-cleanup` da
// biblioteca, registrado por `startWorker` (ver worker/main.ts).
//   atualizar-estatisticas  de hora em hora e uma vez ao subir: contador público da landing;
//   reprocessar-exclusoes   todo dia às 04:00: pedido de exclusão `failed` ganha um pedido novo.
import { id } from "@instantdb/admin";
import { cron, type CronStepCtx } from "instant-commands/admin";
import { atualizarContagem, ehGrupoDeTeste, ESTATISTICAS_ID, type Contagem } from "@amigo/dominio";
import "./commands-register";
import type { AdminDb } from "./handlers/comum";
import { log } from "./nucleo/log";

const ms = (d: string | number | Date) => new Date(d).getTime();

// ---- atualizar-estatisticas -------------------------------------------------------------------

/**
 * Lê o registro público `estatisticas` e os grupos, calcula o novo total (`atualizarContagem`, de
 * @amigo/dominio: só sobe e é idempotente) e grava. `registroId` muda só nos testes.
 */
export async function contarGrupos(db: AdminDb, registroId = ESTATISTICAS_ID): Promise<Contagem> {
  const { grupos, estatisticas } = await db.query({
    grupos: {},
    estatisticas: { $: { where: { id: registroId } } },
  });
  const atual = estatisticas[0];
  const anterior = atual ? { gruposOrganizados: atual.gruposOrganizados, contadoAte: ms(atual.contadoAte) } : null;
  const criadosEm = grupos.filter((g) => !ehGrupoDeTeste(g.titulo)).map((g) => ms(g.criadoEm));
  const nova = atualizarContagem(anterior, criadosEm);
  await db.transact(db.tx.estatisticas[registroId]!.update({ ...nova, atualizadoEm: Date.now() }));
  return nova;
}

export const estatisticas = cron({
  name: "atualizar-estatisticas",
  schedule: "0 * * * *",
  runOnStart: true,
  retry: { maximumAttempts: 3 },
  async run(ctx) {
    const r = await ctx.step("contar", (s: CronStepCtx) => contarGrupos(s.db));
    log("estatisticas.atualizadas", r);
    return r;
  },
});

// ---- reprocessar-exclusoes --------------------------------------------------------------------

/** Com tantos pedidos `failed` do mesmo usuário, o reprocessamento desiste. */
export const MAX_FALHAS = 3;
/** Pedido que impede outro: aberto ou já concluído. */
const PEDIDO_VIVO = new Set(["pending", "scheduled", "running", "done"]);

export type ResumoReprocesso = { criados: number; desistiu: number };

/**
 * Para cada usuário que ainda existe e tem pedido `failed`: sem pedido aberto ou `done` e com menos
 * de `MAX_FALHAS` falhas, cria um pedido novo (`create` com os campos padrão de um pedido do app:
 * `pending`, 0 tentativas); com `MAX_FALHAS` ou mais, desiste e registra `exclusao.desistiu` (só o
 * id do usuário). Idempotente: o pedido criado vira `pending` e barra o próximo.
 */
export async function reprocessar(db: AdminDb): Promise<ResumoReprocesso> {
  const { pedidosExclusao: falhos } = await db.query({
    pedidosExclusao: { $: { where: { status: "failed" } }, usuario: {} },
  });
  const usuarios = [...new Set(falhos.flatMap((p) => (p.usuario ? [p.usuario.id] : [])))];
  const resumo: ResumoReprocesso = { criados: 0, desistiu: 0 };
  if (usuarios.length === 0) return resumo;

  const { pedidosExclusao: todos } = await db.query({
    pedidosExclusao: { $: { where: { "usuario.id": { $in: usuarios } } }, usuario: {} },
  });
  for (const usuario of usuarios) {
    const dele = todos.filter((p) => p.usuario?.id === usuario);
    if (dele.some((p) => PEDIDO_VIVO.has(p.status))) continue;
    const falhas = dele.filter((p) => p.status === "failed").length;
    if (falhas >= MAX_FALHAS) {
      log("exclusao.desistiu", { usuarioId: usuario, falhas });
      resumo.desistiu++;
      continue;
    }
    await db.transact(
      db.tx.pedidosExclusao[id()]!.create({ status: "pending", attempts: 0, createdAt: Date.now() }).link({ usuario }),
    );
    resumo.criados++;
  }
  return resumo;
}

export const reprocessarExclusoes = cron({
  name: "reprocessar-exclusoes",
  schedule: "0 4 * * *",
  timezone: "America/Sao_Paulo",
  async run(ctx) {
    const r = await ctx.step("reprocessar", (s: CronStepCtx) => reprocessar(s.db));
    log("exclusao.reprocessadas", r);
    return r;
  },
});
