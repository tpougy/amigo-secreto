import { describe, expect, test } from "bun:test";
import { chaveAviso, gravarAvisoEnviado, lerAvisoEnviado, mostrarAvisoSorteio } from "./avisoSorteio";

const base = { souOrganizador: true, status: "sorteado", andamento: false, removidoAposSorteio: false };

describe("mostrarAvisoSorteio", () => {
  test("organizador com grupo sorteado e nada pendente", () => {
    expect(mostrarAvisoSorteio(base)).toBe(true);
  });
  test("esconde para participante, fora de 'sorteado', em andamento e com refazer pendente", () => {
    expect(mostrarAvisoSorteio({ ...base, souOrganizador: false })).toBe(false);
    for (const status of ["aberto", "encerrado", null, undefined]) {
      expect(mostrarAvisoSorteio({ ...base, status })).toBe(false);
    }
    expect(mostrarAvisoSorteio({ ...base, andamento: true })).toBe(false);
    expect(mostrarAvisoSorteio({ ...base, removidoAposSorteio: true })).toBe(false);
  });
});

describe("marca de aviso enviado", () => {
  test("chave muda por grupo e por rodada", () => {
    expect(chaveAviso("g1", 1)).toBe("amigo:aviso-sorteio:g1:1");
    expect(chaveAviso("g1", 2)).not.toBe(chaveAviso("g1", 1));
  });
  test("grava e lê", () => {
    const m = new Map<string, string>();
    const arm = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    expect(lerAvisoEnviado("k", arm)).toBe(false);
    gravarAvisoEnviado("k", arm);
    expect(lerAvisoEnviado("k", arm)).toBe(true);
  });
  test("armazenamento ausente ou que lança não quebra", () => {
    const quebrado = {
      getItem: () => {
        throw new Error("bloqueado");
      },
      setItem: () => {
        throw new Error("bloqueado");
      },
    };
    expect(lerAvisoEnviado("k", quebrado)).toBe(false);
    expect(() => gravarAvisoEnviado("k", quebrado)).not.toThrow();
    expect(lerAvisoEnviado("k", undefined)).toBe(false);
  });
});
