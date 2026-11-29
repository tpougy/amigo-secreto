import { describe, expect, test } from "bun:test";
import type { DefCampo } from "@amigo/dominio";
import {
  erroReabertura,
  estadoPainel,
  pedidoDe,
  pedidoEmAndamento,
  reabertoEm,
  paraInputData,
  respostasVisiveis,
  usuarioDaChave,
  type Pedido,
  type SorteioBruto,
} from "./consultas";

const s = (o: Partial<SorteioBruto> & { rodada: number; status: string; createdAt: number }): SorteioBruto => ({
  id: `s${o.createdAt}`,
  ...o,
});
/** O pedido como o `useCommand` o mostra (status/erro) com a rodada e a criação da linha. */
const p = (o: Partial<Pedido> & { status: string; createdAt: number; rodada?: number }): Pedido => ({
  id: `s${o.createdAt}`,
  erro: null,
  ...o,
});

describe("pedidoDe", () => {
  const linhas = [s({ rodada: 2, status: "pending", createdAt: 7 })];
  test("sem comando acompanhado (ou sem status): null", () => {
    expect(pedidoDe({ id: null, status: null, error: null }, linhas)).toBeNull();
    expect(pedidoDe({ id: "s7", status: null, error: null }, linhas)).toBeNull();
  });
  test("status e erro vêm da view; rodada e criação, da linha com o mesmo id", () => {
    // A linha da consulta ainda diz `pending`: vale o status da view.
    expect(pedidoDe({ id: "s7", status: "failed", error: { code: "X", message: "deu ruim" } }, linhas)).toEqual({
      id: "s7",
      status: "failed",
      erro: "deu ruim",
      rodada: 2,
      createdAt: 7,
    });
  });
  test("linha ainda fora da consulta: sem rodada nem criação", () => {
    expect(pedidoDe({ id: "novo", status: "pending", error: null }, linhas)).toEqual({
      id: "novo",
      status: "pending",
      erro: null,
      rodada: undefined,
      createdAt: undefined,
    });
  });
});

describe("pedidoEmAndamento", () => {
  test("pending/running contam; done só enquanto o grupo não chegou à rodada", () => {
    expect(pedidoEmAndamento(null, 0)).toBe(false);
    expect(pedidoEmAndamento(p({ status: "pending", createdAt: 1 }), 0)).toBe(true);
    expect(pedidoEmAndamento(p({ status: "running", createdAt: 1, rodada: 1 }), 0)).toBe(true);
    expect(pedidoEmAndamento(p({ status: "done", createdAt: 1, rodada: 1 }), 0)).toBe(true);
    expect(pedidoEmAndamento(p({ status: "done", createdAt: 1, rodada: 1 }), 1)).toBe(false);
    expect(pedidoEmAndamento(p({ status: "done", createdAt: 1 }), 1)).toBe(false);
    expect(pedidoEmAndamento(p({ status: "failed", createdAt: 1, rodada: 2 }), 1)).toBe(false);
  });
});

describe("estadoPainel", () => {
  test("grupo reaberto (rodadaAtual == rodadaBase) volta a 'nunca'", () => {
    const c = s({ rodada: 1, status: "done", createdAt: 1 });
    const pc = p({ rodada: 1, status: "done", createdAt: 1 });
    expect(estadoPainel(1, pc, [c], 1).tipo).toBe("nunca");
    expect(estadoPainel(1, pc, [c], 0).tipo).toBe("concluido");
    expect(estadoPainel(1, pc, [c], null).tipo).toBe("concluido");
    // Sorteio novo depois de reabrir: andamento, erro (sem "concluído" anterior) e concluído.
    expect(estadoPainel(1, p({ rodada: 2, status: "pending", createdAt: 2 }), [c], 1).tipo).toBe("andamento");
    const e = estadoPainel(1, p({ rodada: 2, status: "failed", createdAt: 2 }), [c], 1);
    expect(e.tipo === "erro" && e.concluido).toBeNull();
    const d = s({ rodada: 2, status: "done", createdAt: 2 });
    const e2 = estadoPainel(2, p({ rodada: 2, status: "done", createdAt: 2 }), [c, d], 1);
    expect(e2.tipo === "concluido" && e2.sorteio?.rodada).toBe(2);
  });
  test("erro de refazer anterior à última reabertura concluída é ignorado", () => {
    const c = s({ rodada: 1, status: "done", createdAt: 1 });
    const erroAntigo = p({ rodada: 2, status: "failed", createdAt: 2 });
    // Refazer falhou (rodada 2), depois o grupo foi reaberto (rodadaBase 1) em t=3.
    expect(estadoPainel(1, erroAntigo, [c], 1, 3).tipo).toBe("nunca");
    // Sem a data da reabertura, vale o erro.
    expect(estadoPainel(1, erroAntigo, [c], 1).tipo).toBe("erro");
    // Erro de um sorteio pedido depois de reabrir continua aparecendo.
    expect(estadoPainel(1, p({ rodada: 2, status: "failed", createdAt: 4 }), [c], 1, 3).tipo).toBe("erro");
  });
  test("reabertoEm: a última reabertura concluída", () => {
    expect(reabertoEm([])).toBeNull();
    expect(
      reabertoEm([
        { id: "a", status: "done", createdAt: 1 },
        { id: "b", status: "done", createdAt: 3 },
        { id: "c", status: "failed", createdAt: 5 },
        { id: "d", status: "pending", createdAt: 6 },
      ]),
    ).toBe(3);
  });
  test("nunca sorteou", () => {
    expect(estadoPainel(0, null, []).tipo).toBe("nunca");
  });
  test("pending/running = andamento, com o pedido da view", () => {
    const pend = p({ rodada: 1, status: "pending", createdAt: 1 });
    const e = estadoPainel(0, pend, []);
    expect(e.tipo === "andamento" && e.pedido).toBe(pend);
    expect(estadoPainel(1, p({ rodada: 2, status: "running", createdAt: 2 }), [s({ rodada: 1, status: "done", createdAt: 1 })]).tipo).toBe(
      "andamento",
    );
    // Linha ainda fora da consulta (sem rodada): o status da view basta.
    expect(estadoPainel(0, p({ status: "pending", createdAt: 1 }), []).tipo).toBe("andamento");
  });
  test("done antes de o grupo chegar à rodada continua andamento (sem piscar o Sortear)", () => {
    expect(estadoPainel(0, p({ rodada: 1, status: "done", createdAt: 1 }), []).tipo).toBe("andamento");
    expect(estadoPainel(1, p({ rodada: 1, status: "done", createdAt: 1 }), [s({ rodada: 1, status: "done", createdAt: 1 })]).tipo).toBe(
      "concluido",
    );
  });
  test("erro na primeira rodada mostra a mensagem do pedido; depois o retry concluído", () => {
    const erro = p({ rodada: 1, status: "failed", createdAt: 1, erro: "São necessários pelo menos 3 participantes" });
    const e = estadoPainel(0, erro, []);
    expect(e.tipo).toBe("erro");
    expect(e.tipo === "erro" && e.pedido.erro).toBe("São necessários pelo menos 3 participantes");
    const d = s({ rodada: 1, status: "done", createdAt: 2 });
    expect(estadoPainel(1, p({ rodada: 1, status: "done", createdAt: 2 }), [d]).tipo).toBe("concluido");
  });
  test("erro ao refazer mantém o concluído anterior", () => {
    const c = s({ rodada: 1, status: "done", createdAt: 1 });
    const e = estadoPainel(1, p({ rodada: 2, status: "failed", createdAt: 2 }), [c]);
    expect(e.tipo === "erro" && e.concluido?.id).toBe(c.id);
  });
  test("concluído aponta para o sorteio da rodada atual", () => {
    const e = estadoPainel(2, p({ rodada: 2, status: "done", createdAt: 2 }), [
      s({ rodada: 1, status: "done", createdAt: 1 }),
      s({ rodada: 2, status: "done", createdAt: 2 }),
    ]);
    expect(e.tipo === "concluido" && e.sorteio?.rodada).toBe(2);
  });
});

describe("respostasVisiveis", () => {
  const campos: DefCampo[] = [
    { id: "a", rotulo: "Gêneros", tipo: "multipla", opcoes: ["Ficção", "Poesia"], obrigatorio: true, ordem: 0 },
    { id: "b", rotulo: "Já li", tipo: "lista", obrigatorio: false, ordem: 1 },
    { id: "c", rotulo: "Obs", tipo: "texto-curto", obrigatorio: false, ordem: 2 },
  ];
  test("ordem dos campos, opção removida podada, vazio e campo inexistente fora", () => {
    const r = respostasVisiveis(campos, [
      { valor: "nota", campo: { id: "c" } },
      { valor: ["Ficção", "Terror"], campo: { id: "a" } },
      { valor: [], campo: { id: "b" } },
      { valor: "x", campo: { id: "sumiu" } },
      { valor: "sem campo", campo: null },
    ]);
    expect(r.map((x) => [x.campo.id, x.valor])).toEqual([
      ["a", ["Ficção"]],
      ["c", "nota"],
    ]);
  });
});

test("usuarioDaChave", () => {
  expect(usuarioDaChave("g1:u1")).toBe("u1");
  expect(usuarioDaChave("g1")).toBeNull();
  expect(usuarioDaChave("g1:")).toBeNull();
});

test("paraInputData no fuso de São Paulo", () => {
  expect(paraInputData("2026-12-10T12:00:00.000Z")).toBe("2026-12-10");
  expect(paraInputData(null)).toBe("");
});

describe("erroReabertura", () => {
  const r = (status: string, createdAt: number, erro: string | null = null): Pedido => ({ id: `r${createdAt}`, status, createdAt, erro });
  test("só com o grupo sorteado e a última reabertura falhada", () => {
    expect(erroReabertura("sorteado", r("failed", 2, "Há um sorteio em andamento"))).toBe("Há um sorteio em andamento");
    expect(erroReabertura("aberto", r("failed", 2, "O grupo não está sorteado"))).toBeNull();
    expect(erroReabertura("sorteado", r("done", 2))).toBeNull();
    expect(erroReabertura("sorteado", r("running", 2))).toBeNull();
    expect(erroReabertura("sorteado", null)).toBeNull();
    expect(erroReabertura("sorteado", r("failed", 2))).toBe("erro desconhecido");
  });
  test("erro de antes do sorteio vigente some", () => {
    // Clique duplo antes de um sorteio novo (concluído em 5): o erro velho some.
    expect(erroReabertura("sorteado", r("failed", 2, "O grupo não está sorteado"), 5)).toBeNull();
    expect(erroReabertura("sorteado", r("failed", 6, "Há um sorteio em andamento"), 5)).toBe("Há um sorteio em andamento");
  });
});
