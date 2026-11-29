// Handler `exclusao-conta` (instant-commands v2): do pedido criado pela pessoa em /conta à conta
// apagada. O cliente não pode apagar `$users` (regra "false"), então o worker, como admin,
// executa o plano de `planoApagarConta` (@amigo/dominio). O usuário é apagado no último passo,
// antes do `done`: se esse passo esgotar as tentativas, o pedido fica `failed` e o reprocessamento
// diário cria um novo. O pedido sobrevive ao usuário (sem cascata). Saídas de passo: só contagens.
import { lookup } from "@instantdb/admin";
import { handler, type Passo } from "instant-commands/admin";
import { APELIDO_REMOVIDO, caminhoCapa, planoApagarConta, resumoPlano, type DadosConta } from "@amigo/dominio";
import schema from "@amigo/instant";
import "../commands-register";

type S = Passo<"exclusao-conta">;
type Resumo = ReturnType<typeof resumoPlano>;

const SEM_RESUMO: Resumo = { anonimizadas: 0, semRefazer: 0, apagadas: 0, grupos: 0 };

/** Estado atual da conta, só com ids (a entrada de `planoApagarConta`). */
async function dadosDaConta(s: S, usuarioId: string): Promise<DadosConta> {
  const { $users } = await s.db.query({
    $users: {
      $: { where: { id: usuarioId } },
      participacoes: { grupo: {}, respostas: {} },
      gruposOrganizados: {},
    },
  });
  const u = $users[0];
  return {
    usuarioId,
    participacoes: (u?.participacoes ?? []).flatMap((p) =>
      p.grupo
        ? [{
            participanteId: p.id,
            grupoId: p.grupo.id,
            status: p.grupo.status,
            rodadaAtual: p.grupo.rodadaAtual,
            rodadaBase: p.grupo.rodadaBase ?? null,
            respostas: p.respostas.map((r) => r.id),
          }]
        : [],
    ),
    gruposOrganizados: (u?.gruposOrganizados ?? []).map((g) => g.id),
  };
}

/**
 * Passo `limparDados`: participações e grupos num `s.commit` só, a partir do estado ATUAL (de
 * novo, depois de aplicado o plano fica vazio). Grupo já sorteado (não reaberto): a participação
 * fica como "Participante removido", `removidoNaRodada` = rodada atual (dispara o banner do
 * organizador), sem usuário e sem respostas. Grupo sem sorteio ou reaberto: a participação é
 * apagada. Grupos organizados: apagados, com a capa. A saída é o resumo (só contagens).
 */
async function limparDados(s: S, usuarioId: string) {
  const ops = planoApagarConta(await dadosDaConta(s, usuarioId));
  const chunks = ops.flatMap((o): unknown[] => {
    switch (o.tipo) {
      case "anonimizar":
        return [
          s.db.tx.participantes[o.participanteId]!
            .update({ removido: true, removidoNaRodada: o.rodada, apelido: APELIDO_REMOVIDO })
            .unlink({ usuario: usuarioId }),
          ...o.respostas.map((r) => s.db.tx.respostas[r]!.delete()),
        ];
      case "apagar-participacao":
        return [s.db.tx.participantes[o.participanteId]!.delete()];
      case "apagar-grupo":
        // delete por lookup de path inexistente é no-op (grupo sem capa).
        return [s.db.tx.$files[lookup("path", caminhoCapa(o.grupoId))]!.delete(), s.db.tx.grupos[o.grupoId]!.delete()];
      default:
        return [];
    }
  });
  return s.commit(chunks, resumoPlano(ops));
}

/** Passo `apagarUsuario`: idempotente (usuário que já não existe é ignorado pelo Instant). */
async function apagarUsuario(s: S, usuarioId: string | null, resumo: Resumo) {
  if (usuarioId) await s.db.auth.deleteUser({ id: usuarioId });
  return s.done([], resumo);
}

/** O handler da `exclusao-conta`. Sem `queue`: pedidos de pessoas diferentes não competem. */
export const exclusaoConta = handler(schema.commands["exclusao-conta"], {
  retry: "longo",
  steps: { limparDados, apagarUsuario },
  async run(ctx, { usuario }) {
    // Sem `usuario`: o `$users` já sumiu (o link vai junto), nada a limpar.
    const resumo = usuario ? await ctx.steps.limparDados(usuario) : SEM_RESUMO;
    return ctx.steps.apagarUsuario(usuario ?? null, resumo);
  },
});

// Ponte até a Tarefa 4: o main.ts v1 ainda registra o handler OpenWorkflow.
export { criarExclusaoContaHandler } from "./legado/exclusaoConta";
