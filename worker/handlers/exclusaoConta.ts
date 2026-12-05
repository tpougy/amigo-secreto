// Handler `exclusao-conta` (instant-commands V3): do pedido criado pela pessoa em /conta à conta
// apagada. O cliente não pode apagar `$users` (regra "false"), então o worker, como admin,
// executa o plano de `planoApagarConta` (@amigo/dominio), em fatias de até 450 operações. O usuário é apagado no último passo,
// antes do `done`: se esse passo esgotar as tentativas, o pedido fica `failed` e o reprocessamento
// diário cria um novo. O pedido sobrevive ao usuário (sem cascata). Saídas de passo: só contagens.
import { lookup } from "@instantdb/admin";
import { handler, type Committed, type Step } from "instant-commands/admin";
import { APELIDO_REMOVIDO, caminhoCapa, planoApagarConta, resumoPlano, type DadosConta } from "@amigo/dominio";
import schema from "@amigo/instant";
import "../commands-register";

type S = Step<"exclusao-conta">;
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
 * Máximo de operações de negócio por fatia de `limparDados` (o motor recusa um commit com mais de
 * 500). Objeto mutável só para os testes baixarem o tamanho (`fatia.ops`).
 */
export const fatia = { ops: 450 };

/** Saída de uma fatia: o resumo do plano completo (lido na 1ª fatia) e se ainda sobrou trabalho. */
type Fatia = { resumo: Resumo; mais: boolean };

/** As operações de banco de uma operação do plano, na ordem em que podem ser cortadas. */
function chunksDe(s: S, usuarioId: string, o: ReturnType<typeof planoApagarConta>[number]): unknown[] {
  switch (o.tipo) {
    case "anonimizar":
      // As respostas antes da participação: se a fatia cortar no meio, a participação continua
      // ligada ao usuário e a próxima fatia (que replaneja) apaga as respostas que faltaram.
      return [
        ...o.respostas.map((r) => s.db.tx.respostas[r]!.delete()),
        s.db.tx.participantes[o.participanteId]!
          .update({ removido: true, removidoNaRodada: o.rodada, apelido: APELIDO_REMOVIDO })
          .unlink({ usuario: usuarioId }),
      ];
    case "apagar-participacao":
      return [s.db.tx.participantes[o.participanteId]!.delete()];
    case "apagar-grupo":
      // delete por lookup de path inexistente é no-op (grupo sem capa). A capa antes do grupo: se
      // a fatia cortar entre os dois, a próxima apaga o grupo (e repete o no-op da capa).
      return [s.db.tx.$files[lookup("path", caminhoCapa(o.grupoId))]!.delete(), s.db.tx.grupos[o.grupoId]!.delete()];
    default:
      return [];
  }
}

/**
 * Uma fatia de `limparDados` (passo `limpar:<n>`): replaneja a partir do estado ATUAL e grava até
 * `fatia.ops` operações num `s.commit`. Grupo já sorteado (não reaberto): a participação fica como
 * "Participante removido", `removidoNaRodada` = rodada atual (dispara o banner do organizador), sem
 * usuário e sem respostas. Grupo sem sorteio ou reaberto: a participação é apagada. Grupos
 * organizados: apagados, com a capa. Cada fatia aplicada some do plano seguinte, então o laço
 * termina; numa reexecução, as fatias já gravadas devolvem a saída registrada (mesma sequência de
 * nomes). A saída tem só contagens.
 */
async function limparFatia(s: S, usuarioId: string): Promise<Committed<Fatia>> {
  const ops = planoApagarConta(await dadosDaConta(s, usuarioId));
  const chunks = ops.flatMap((o) => chunksDe(s, usuarioId, o));
  return s.commit(chunks.slice(0, fatia.ops), { resumo: resumoPlano(ops), mais: chunks.length > fatia.ops });
}

/** Passo `apagarUsuario`: idempotente (usuário que já não existe é ignorado pelo Instant). */
async function apagarUsuario(s: S, usuarioId: string | null, resumo: Resumo) {
  if (usuarioId) await s.db.auth.deleteUser({ id: usuarioId });
  return s.done([], resumo);
}

/** O handler da `exclusao-conta`. Sem `queue`: pedidos de pessoas diferentes não competem. */
export const exclusaoConta = handler(schema.commands["exclusao-conta"], {
  retry: "long",
  steps: { apagarUsuario },
  async run(ctx, { usuario }) {
    // Sem `usuario`: o `$users` já sumiu (o link vai junto), nada a limpar. Com ele, `limparDados`
    // em fatias `limpar:1`, `limpar:2`… até o plano caber numa só; o resumo é o da 1ª (o plano
    // inteiro, antes de qualquer fatia).
    let resumo = SEM_RESUMO;
    if (usuario) {
      for (let n = 1; ; n++) {
        const f = await ctx.step(`limpar:${n}`, limparFatia, usuario);
        if (n === 1) resumo = f.resumo;
        if (!f.mais) break;
      }
    }
    return ctx.steps.apagarUsuario(usuario ?? null, resumo);
  },
});
