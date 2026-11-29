// Handler `reabertura` (instant-commands v2): da reabertura pedida pelo organizador ao grupo
// aberto de novo. O organizador não enxerga os pares (regra), então não consegue apagá-los: ele
// cria uma `reaberturas` e o worker, como admin, desfaz o sorteio. Saídas de passo: só ids.
// `reaberturas.error` é visível aos membros: só as mensagens do `errors` da declaração.
import { handler, type Passo } from "instant-commands/admin";
import schema from "@amigo/instant";
import "../commands-register";

type S = Passo<"reabertura">;

const aberto = (status: string | null | undefined) => status === "pending" || status === "running";

/** Mensagem gravada nas irmãs que esta reabertura encerra (a da declaração). */
const MSG_NAO_SORTEADO = schema.commands.reabertura.spec.errors!.GRUPO_NAO_SORTEADO!;

/** Grupo existe, está `sorteado` e não tem sorteio aberto; senão, `s.fail` com o código. */
function conferir(s: S, g: { status: string; sorteios: { status: string }[] } | undefined): void {
  if (!g) s.fail("GRUPO_INEXISTENTE");
  else if (g.status !== "sorteado") s.fail("GRUPO_NAO_SORTEADO");
  else if (g.sorteios.some((x) => aberto(x.status))) s.fail("SORTEIO_EM_ANDAMENTO");
}

/** Passo `carregar`: confere o grupo e devolve o id dele. */
async function carregar(s: S, grupo: string): Promise<{ grupoId: string }> {
  const { grupos } = await s.db.query({ grupos: { $: { where: { id: grupo } }, sorteios: {} } });
  const g = grupos[0];
  conferir(s, g);
  return { grupoId: g!.id };
}

/**
 * Passo `reabrir`. Relê o grupo (os pares e a `rodadaAtual` vêm daqui) e, num `s.done` só:
 * apaga todos os pares do grupo, grava `aberto` e `rodadaBase = rodadaAtual` (`upsert: false`:
 * grupo apagado no meio derruba a transação) e marca as outras reaberturas abertas do grupo
 * (duplo clique) `failed` com "não está sorteado". Se uma delas ficasse aberta (retry longo) até
 * depois de um sorteio novo, encontraria o grupo `sorteado` e apagaria os pares novos. As irmãs
 * são outros commands (`ctx.schedule.cancel` não as alcança): o status terminal é gravado direto,
 * e o motor não executa um command que já encontra terminal.
 */
async function reabrir(s: S, grupoId: string) {
  const { grupos } = await s.db.query({
    grupos: { $: { where: { id: grupoId } }, sorteios: { pares: {} }, reaberturas: {} },
  });
  const g = grupos[0];
  conferir(s, g);
  const pares = g!.sorteios.flatMap((x) => x.pares);
  const irmas = g!.reaberturas.filter((x) => x.id !== s.command.id && aberto(x.status));
  const agora = Date.now();
  return s.done(
    [
      ...pares.map((p) => s.db.tx.pares[p.id]!.delete()),
      s.db.tx.grupos[grupoId]!.update({ status: "aberto", rodadaBase: g!.rodadaAtual }, { upsert: false }),
      ...irmas.map((x) =>
        s.db.tx.reaberturas[x.id]!.update(
          { status: "failed", errorCode: "GRUPO_NAO_SORTEADO", error: MSG_NAO_SORTEADO, finishedAt: agora },
          { upsert: false },
        ),
      ),
    ],
    { pares: pares.length },
  );
}

/** O handler da `reabertura`. */
export const reabertura = handler(schema.commands.reabertura, {
  retry: "longo",
  queue: { by: "grupo" },
  steps: { carregar, reabrir },
  async run(ctx, { grupo }) {
    const { grupoId } = await ctx.steps.carregar(grupo);
    return ctx.steps.reabrir(grupoId);
  },
});

// Ponte até a Tarefa 4: o main.ts v1 ainda registra o handler OpenWorkflow.
export { criarReaberturaHandler } from "./legado/reabertura";
