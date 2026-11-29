// Consulta da página do grupo e funções puras que leem o resultado (testadas em consultas.test.ts).
import { isoParaDia, limparRespostas, type DefCampo, type TipoCampo, type ValorResposta } from "@amigo/dominio";

/**
 * Tudo que a página do grupo precisa, numa consulta só. As regras do Instant recortam o resto:
 * - `organizador` só aparece para o próprio organizador (`$users.view`);
 * - `restricoes` só para o organizador;
 * - `participantes` (raiz) é o MEU participante; `doando` é o meu par (pares: só o doador vê),
 *   e as respostas do receptor só são visíveis para quem o tirou.
 */
export function consultaGrupo(grupoId: string, usuarioId: string) {
  return {
    grupos: {
      $: { where: { id: grupoId } },
      organizador: {},
      capa: {},
      campos: {},
      participantes: {},
      restricoes: { participanteA: {}, participanteB: {} },
      sorteios: {},
      reaberturas: {},
    },
    participantes: {
      $: { where: { "usuario.id": usuarioId, "grupo.id": grupoId, removido: false } },
      respostas: { campo: {} },
      doando: { sorteio: {}, receptor: { respostas: { campo: {} } } },
    },
  };
}

export type CampoBruto = {
  id: string;
  rotulo: string;
  ajuda?: string | null;
  tipo: string;
  opcoes?: unknown;
  obrigatorio: boolean;
  ordem: number;
};

export function paraDefCampos(campos: CampoBruto[]): DefCampo[] {
  return campos
    .map((c) => ({
      id: c.id,
      rotulo: c.rotulo,
      ajuda: c.ajuda ?? undefined,
      tipo: c.tipo as TipoCampo,
      opcoes: Array.isArray(c.opcoes) ? (c.opcoes as string[]) : undefined,
      obrigatorio: c.obrigatorio,
      ordem: c.ordem,
    }))
    .sort((a, b) => a.ordem - b.ordem);
}

export type SorteioBruto = {
  id: string;
  status: string;
  rodada: number;
  createdAt: string | number;
  finishedAt?: string | number | null;
};

/**
 * O pedido acompanhado pelo `useCommand` (`latest` do grupo): `status` e `erro` vêm da view (estado
 * do servidor, com a mensagem da declaração); `rodada` e `createdAt`, que não mudam, da linha com o
 * mesmo id na consulta da página (ausentes enquanto a linha não chega).
 */
export type Pedido = {
  id: string;
  status: string;
  erro: string | null;
  rodada?: number;
  createdAt?: string | number | null;
};

type VistaComando = { id: string | null; status: string | null; error: { message: string } | null };

/** O `Pedido` de uma view do `useCommand`, completado pela linha da consulta (`null`: nada acompanhado). */
export function pedidoDe(
  vista: VistaComando,
  linhas: { id: string; rodada?: number; createdAt?: string | number | null }[],
): Pedido | null {
  if (!vista.id || !vista.status) return null;
  const linha = linhas.find((l) => l.id === vista.id);
  return {
    id: vista.id,
    status: vista.status,
    erro: vista.error?.message ?? null,
    rodada: linha?.rodada,
    createdAt: linha?.createdAt,
  };
}

/**
 * O sorteio pedido ainda não vale: `pending`/`running`, ou `done` antes de o grupo chegar à rodada
 * dele (a view e a consulta do grupo são entregues separadamente; sem isso o Sortear piscaria).
 */
export function pedidoEmAndamento(pedido: Pedido | null, rodadaAtual: number): boolean {
  if (!pedido) return false;
  if (pedido.status === "pending" || pedido.status === "running") return true;
  return pedido.status === "done" && pedido.rodada != null && pedido.rodada > rodadaAtual;
}

export type EstadoPainel =
  /** Nenhum sorteio concluído e nada em andamento nem com erro. */
  | { tipo: "nunca" }
  /** Pedido em andamento (`pedidoEmAndamento`). */
  | { tipo: "andamento"; pedido: Pedido }
  /** O último pedido (rodada ainda não concluída) falhou. */
  | { tipo: "erro"; pedido: Pedido; concluido: SorteioBruto | null }
  /** Rodada atual concluída. */
  | { tipo: "concluido"; sorteio: SorteioBruto | null };

const ms = (d: string | number | null | undefined) => (d == null ? 0 : new Date(d).getTime());

/** O sorteio concluído da rodada atual (o que vale agora). */
export function sorteioVigente(sorteios: SorteioBruto[], rodadaAtual: number): SorteioBruto | null {
  if (rodadaAtual < 1) return null;
  return sorteios.find((s) => s.status === "done" && s.rodada === rodadaAtual) ?? null;
}

/**
 * Estado do painel do organizador, a partir do último pedido (`pedido`, do `useCommand`) e das linhas
 * de `sorteios` (para achar o concluído da rodada atual). Depois de reabrir (`rodadaAtual ==
 * rodadaBase`), os pares foram apagados: o sorteio concluído da rodada atual não vale mais e o painel
 * volta a "nunca". Um pedido `failed` criado antes da última reabertura concluída (`reabertoEm`)
 * também não interessa mais.
 */
export function estadoPainel(
  rodadaAtual: number,
  pedido: Pedido | null,
  sorteios: SorteioBruto[],
  rodadaBase?: number | null,
  reabertoEm?: string | number | null,
): EstadoPainel {
  const sorteouNestaAbertura = rodadaAtual > (rodadaBase ?? 0);
  const vigente = sorteouNestaAbertura ? sorteioVigente(sorteios, rodadaAtual) : null;
  if (pedido && pedidoEmAndamento(pedido, rodadaAtual)) return { tipo: "andamento", pedido };
  if (
    pedido?.status === "failed" &&
    (pedido.rodada ?? Infinity) > rodadaAtual &&
    ms(pedido.createdAt) >= ms(reabertoEm)
  ) {
    return { tipo: "erro", pedido, concluido: vigente };
  }
  if (sorteouNestaAbertura) return { tipo: "concluido", sorteio: vigente };
  return { tipo: "nunca" };
}

export type RespostaBruta = { valor: unknown; campo?: { id: string } | null };

/** Respostas válidas de um perfil, na ordem dos campos (o que "Você tirou" mostra). */
export function respostasVisiveis(
  campos: DefCampo[],
  respostas: RespostaBruta[],
): { campo: DefCampo; valor: ValorResposta }[] {
  const mapa: Record<string, unknown> = {};
  for (const r of respostas) if (r.campo) mapa[r.campo.id] = r.valor;
  const limpas = limparRespostas(campos, mapa);
  return campos.flatMap((c) => (c.id in limpas ? [{ campo: c, valor: limpas[c.id]! }] : []));
}

/** Id do usuário a partir da chave do participante (`<grupoId>:<userId>`): o organizador não vê o `$users` do membro. */
export function usuarioDaChave(chave: string): string | null {
  const i = chave.indexOf(":");
  return i > 0 && i < chave.length - 1 ? chave.slice(i + 1) : null;
}

export function dataBr(d: string | number | null | undefined): string | null {
  return d ? new Date(d).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" }) : null;
}

/** `Date`/ISO do Instant → `YYYY-MM-DD` (para `<input type="date">`), no fuso de São Paulo. */
export const paraInputData = (d: string | number | null | undefined): string => isoParaDia(d);

export type ReaberturaBruta = { id: string; status: string; createdAt: string | number };

/** Quando foi pedida a última reabertura concluída (`null` se o grupo nunca foi reaberto). */
export function reabertoEm(reaberturas: ReaberturaBruta[]): string | number | null {
  const concluidas = reaberturas.filter((r) => r.status === "done");
  return concluidas.sort((a, b) => ms(b.createdAt) - ms(a.createdAt))[0]?.createdAt ?? null;
}

/**
 * Erro da última reabertura (o pedido do `useCommand`), para mostrar no painel. Só vale com o grupo
 * `sorteado` e se a reabertura foi pedida depois do sorteio vigente (`sorteadoEm`): um erro de clique
 * duplo ("O grupo não está sorteado") de antes de um novo sorteio não interessa mais.
 */
export function erroReabertura(
  status: string,
  pedido: Pedido | null,
  sorteadoEm?: string | number | null,
): string | null {
  if (status !== "sorteado" || pedido?.status !== "failed" || ms(pedido.createdAt) < ms(sorteadoEm)) return null;
  return pedido.erro ?? "erro desconhecido";
}
