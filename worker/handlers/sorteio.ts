// Handler `sorteio` (instant-commands v2): do sorteio pedido pelo organizador aos pares gravados.
// O motor só chama o handler com o pedido aberto e grava `running`/`failed`/`done` na própria
// linha. As saídas dos passos (gravadas em `icSteps`) têm só ids e números: os pares (quem tira
// quem) nunca saem de `gravarPares`, que os calcula e os grava no mesmo `s.done`. O sorteio é
// determinístico pela seed = HMAC(SORTEIO_SEGREDO, id do command) (nucleo/seed.ts); a seed e o
// segredo nunca vão para saída de passo nem para log. `sorteios.error` é visível aos membros: só
// as mensagens do `errors` da declaração (pacotes/instant/schema.ts) ou o `defaultErrorMessage`.
import { lookup } from "@instantdb/admin";
import { handler, type Passo } from "instant-commands/admin";
import { ErroSorteio, sortear, type Restricao } from "@amigo/dominio";
import schema from "@amigo/instant";
import "../commands-register";
import { seedDoSorteio, validarSegredo } from "../nucleo/seed";

/** Sorteios por abertura do grupo (reabrir grava `rodadaBase = rodadaAtual`). */
export const LIMITE_RODADAS = 3;

/**
 * A rodada pedida é a seguinte à atual e cabe no limite da abertura.
 * `rodadaBase` ausente (grupo de antes de reabrir existir) vale 0.
 */
export function rodadaValida(rodada: number, rodadaAtual: number, rodadaBase: number | null | undefined): boolean {
  return rodada === rodadaAtual + 1 && rodada - (rodadaBase ?? 0) <= LIMITE_RODADAS;
}

/** O que `carregar` devolve (só ids e números). */
export type Carga = {
  grupoId: string;
  rodada: number;
  participantes: string[];
  restricoes: Restricao[];
  paresAntigos: string[];
};

type S = Passo<"sorteio">;

const ativosDe = (participantes: { id: string; removido?: boolean | null }[]) =>
  participantes.filter((p) => !p.removido).map((p) => p.id).sort();

/**
 * Passo `carregar`: grupo inexistente, encerrado ou rodada fora de sequência/acima do limite da
 * abertura → `s.fail`. Restrição que cita participante removido (ou sem um dos lados) é ignorada.
 * Os pares deste mesmo sorteio não são "antigos": o upsert por chave os reaproveita.
 */
async function carregar(s: S, grupo: string, rodada: number): Promise<Carga> {
  const { grupos } = await s.db.query({
    grupos: {
      $: { where: { id: grupo } },
      participantes: {},
      restricoes: { participanteA: {}, participanteB: {} },
    },
  });
  const g = grupos[0];
  if (!g) return s.fail("GRUPO_INEXISTENTE");
  // Só aqui: encerrar o grupo é recusado com um command aberto (ruling R4, `statusSemTrava`).
  if (g.status === "encerrado") return s.fail("GRUPO_ENCERRADO");
  if (!rodadaValida(rodada, g.rodadaAtual, g.rodadaBase)) return s.fail("RODADA_INVALIDA");

  const participantes = ativosDe(g.participantes);
  const ativos = new Set(participantes);
  const restricoes: Restricao[] = [];
  for (const r of g.restricoes) {
    const a = r.participanteA?.id;
    const b = r.participanteB?.id;
    if (a && b && ativos.has(a) && ativos.has(b)) restricoes.push({ a, b });
  }

  const { pares } = await s.db.query({ pares: { $: { where: { "sorteio.grupo.id": g.id } } } });
  const paresAntigos = pares.filter((p) => !p.chave.startsWith(`${s.command.id}:`)).map((p) => p.id);
  return { grupoId: g.id, rodada, participantes, restricoes, paresAntigos };
}

/**
 * Passo `gravarPares`. Relê os participantes ativos no mesmo passo do `s.done`: o organizador
 * ainda pode apagar participantes com o sorteio aberto (ruling R3: o `delete` fica fora das
 * `locks`), e um par com quem saiu não pode ser gravado → `s.fail("PARTICIPANTES_MUDARAM")`.
 * O `encerrado` não é relido: encerrar o grupo é recusado com o sorteio aberto (ruling R4).
 * `ErroSorteio` (poucos participantes, restrições impossíveis) → `s.fail` com o código dele.
 * Senão, num `s.done` só: apaga os pares da rodada anterior (doador/receptor são one-to-one),
 * grava os novos por upsert na chave `<sorteioId>:<doador>` e marca o grupo `sorteado` (com
 * `upsert: false`: grupo apagado no meio derruba a transação inteira, sem fantasma).
 */
async function gravarPares(s: S, carga: Carga, segredo: string) {
  const { grupos } = await s.db.query({ grupos: { $: { where: { id: carga.grupoId } }, participantes: {} } });
  const g = grupos[0];
  if (!g) return s.fail("GRUPO_INEXISTENTE");
  if (ativosDe(g.participantes).join(",") !== carga.participantes.join(",")) return s.fail("PARTICIPANTES_MUDARAM");

  let pares: ReturnType<typeof sortear>;
  try {
    pares = sortear(carga.participantes, carga.restricoes, seedDoSorteio(segredo, s.command.id));
  } catch (e) {
    if (!(e instanceof ErroSorteio)) throw e;
    return s.fail(e.codigo === "poucos-participantes" ? "POUCOS_PARTICIPANTES" : "RESTRICOES_IMPOSSIVEIS");
  }
  return s.done(
    [
      ...carga.paresAntigos.map((p) => s.db.tx.pares[p]!.delete()),
      ...pares.map((p) =>
        // Upsert: o lookup cria o par com `chave` se ele não existe (update vazio).
        s.db.tx.pares[lookup("chave", `${s.command.id}:${p.doador}`)]!
          .update({})
          .link({ sorteio: s.command.id, doador: p.doador, receptor: p.receptor }),
      ),
      s.db.tx.grupos[carga.grupoId]!.update({ status: "sorteado", rodadaAtual: carga.rodada }, { upsert: false }),
    ],
    { pares: pares.length },
  );
}

/** O handler do `sorteio`. `segredo` = SORTEIO_SEGREDO (seed; validado aqui, nunca sai do processo). */
export function sorteio(opcoes: { segredo: string }) {
  const segredo = validarSegredo(opcoes.segredo);
  return handler(schema.commands.sorteio, {
    retry: "longo",
    queue: { by: "grupo" },
    steps: {
      carregar,
      // O segredo entra por closure: nunca é argumento nem saída de passo.
      gravarPares: (s: S, carga: Carga) => gravarPares(s, carga, segredo),
    },
    async run(ctx, { grupo, rodada }) {
      ctx.progress("embaralhando");
      const carga = await ctx.steps.carregar(grupo, rodada);
      ctx.progress("sorteando");
      return ctx.steps.gravarPares(carga);
    },
  });
}

// Ponte até a Tarefa 4: o main.ts v1 ainda registra o handler OpenWorkflow.
export { aoFalharSorteio, criarSorteioHandler } from "./legado/sorteio";
