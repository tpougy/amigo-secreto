// Handler `sorteio` (v2): `testCommand` contra o app de TESTE (o pedido passa pelas regras como o
// organizador, o motor roda o handler no processo) e `runCommand` (motor real, MemoryStore).
// Sem worker do mesmo app no ar durante os testes; cada teste confere só os próprios ids.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { id } from "@instantdb/admin";
import { testCommand } from "instant-commands/testing";
import { sortear } from "@amigo/dominio";
import schema from "@amigo/instant";
import { adminTeste, criarGrupoTeste, criarUsuario, entrar, limparTudo, novoPrefixo, type Usuario } from "@amigo/instant/teste";
import { seedDoSorteio } from "../nucleo/seed";
import type { AdminDb } from "./comum";
import { rodadaValida, sorteio } from "./sorteio";

setDefaultTimeout(60_000);

const PREFIXO = novoPrefixo("worker-sorteio");
const admin = adminTeste();
/** Segredo da seed só para os testes (em produção: `dokku config` do amigo-worker). */
const SEGREDO_TESTE = "0123456789abcdef".repeat(4);
const handlerSorteio = sorteio({ segredo: SEGREDO_TESTE });

afterAll(async () => {
  await limparTudo(PREFIXO);
});

type Grupo = { grupoId: string; org: Usuario; participantes: string[] };

/** Grupo aberto de `n` participantes (o organizador incluído). */
async function grupoCom(n: number): Promise<Grupo> {
  const org = await criarUsuario(PREFIXO);
  const g = await criarGrupoTeste(org);
  const participantes = [await entrar(org, g.grupoId, g.codigo)];
  for (let i = 1; i < n; i++) participantes.push(await entrar(await criarUsuario(PREFIXO), g.grupoId, g.codigo));
  return { grupoId: g.grupoId, org, participantes };
}

async function restringir(g: Grupo, a: string, b: string) {
  await g.org.db.transact(
    g.org.db.tx.restricoes[id()]!.create({}).link({ grupo: g.grupoId, participanteA: a, participanteB: b }),
  );
}

type Log = { ev: string; f: Record<string, unknown> };

/** `testCommand` com o handler do sorteio sobre `db` (o admin, ou um Proxy dele); guarda os logs. */
function enviar(db: AdminDb = admin) {
  const logs: Log[] = [];
  const tc = testCommand(schema, [handlerSorteio], db, { log: (ev, f) => logs.push({ ev, f }) });
  return {
    logs,
    como: (u: { db: unknown }, args: { grupo: string; rodada: number }) => tc.as(u).send("sorteio", args),
  };
}

const lerSorteio = async (sid: string) =>
  (await admin.query({ sorteios: { $: { where: { id: sid } }, pares: {} } })).sorteios[0];
const lerGrupo = async (grupoId: string) =>
  (await admin.query({ grupos: { $: { where: { id: grupoId } } } })).grupos[0];
const paresDoGrupo = async (grupoId: string) =>
  (await admin.query({ pares: { $: { where: { "sorteio.grupo.id": grupoId } }, doador: {}, receptor: {} } })).pares;

/** A consulta de `grupos` de um passo: `carregar` pede as restrições, `gravarPares` não. */
const consultaDeGrupos = (q: unknown): "carregar" | "gravarPares" | null => {
  const g = (q as { grupos?: Record<string, unknown> } | null)?.grupos;
  if (!g || typeof g !== "object") return null;
  return "restricoes" in g ? "carregar" : "participantes" in g ? "gravarPares" : null;
};

/**
 * O admin de teste com `antes(passo)` executado antes de cada consulta de `grupos` dos passos
 * (para mudar o mundo "durante o run"), e `transact` trocável. Métodos ligados ao admin real.
 */
function dbCom(o: {
  antes?: (passo: "carregar" | "gravarPares") => Promise<void>;
  transact?: (real: AdminDb["transact"], chunks: unknown) => Promise<unknown>;
}): AdminDb {
  return new Proxy(admin, {
    get(t, k) {
      const v = Reflect.get(t, k, t);
      if (k === "query" && o.antes) {
        return async (q: unknown, ...resto: unknown[]) => {
          const passo = consultaDeGrupos(q);
          if (passo) await o.antes!(passo);
          return (t.query as any)(q, ...resto);
        };
      }
      if (k === "transact" && o.transact) return (chunks: unknown) => o.transact!(t.transact.bind(t), chunks);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

describe("rodadaValida: limite de rodadas por abertura", () => {
  test("rodadaBase ausente vale 0", () => {
    expect(rodadaValida(1, 0, undefined)).toBe(true);
    expect(rodadaValida(3, 2, undefined)).toBe(true);
    expect(rodadaValida(4, 3, undefined)).toBe(false);
    expect(rodadaValida(4, 3, null)).toBe(false);
    expect(rodadaValida(4, 3, 1)).toBe(true);
    expect(rodadaValida(5, 4, 1)).toBe(false);
    expect(rodadaValida(3, 1, 1)).toBe(false); // fora de sequência
  });
});

describe("handler sorteio (testCommand)", () => {
  test("feliz: done com N pares, cada participante com exatamente um par, grupo sorteado, pares da seed", async () => {
    const g = await grupoCom(4);
    const v = await enviar().como(g.org, { grupo: g.grupoId, rodada: 1 });
    expect(v.status).toBe("done");
    expect(v.result).toEqual({ pares: 4 });
    expect(v.error).toBeNull();
    expect(v.phase).toBeNull(); // o terminal zera a fase
    const sid = v.id!;
    expect((await lerSorteio(sid))!.chave).toBe(`${g.grupoId}:1`);

    const grupo = (await lerGrupo(g.grupoId))!;
    expect(grupo.status).toBe("sorteado");
    expect(grupo.rodadaAtual).toBe(1);
    const pares = await paresDoGrupo(g.grupoId);
    const todos = [...g.participantes].sort();
    expect(pares.map((p) => p.doador!.id).sort()).toEqual(todos);
    expect(pares.map((p) => p.receptor!.id).sort()).toEqual(todos);
    // Determinismo: a seed é HMAC(segredo, id do command), e os pares gravados batem com ela.
    const esperado = sortear(todos, [], seedDoSorteio(SEGREDO_TESTE, sid)).map((p) => `${p.doador}>${p.receptor}`).sort();
    expect(pares.map((p) => `${p.doador!.id}>${p.receptor!.id}`).sort()).toEqual(esperado);

    // Rodada 2, com um participante a menos: os pares antigos saem, só os novos ficam.
    const antigos = pares.map((p) => p.id);
    await admin.transact(admin.tx.participantes[g.participantes[3]!]!.update({ removido: true }));
    const v2 = await enviar().como(g.org, { grupo: g.grupoId, rodada: 2 });
    expect(v2.status).toBe("done");
    expect(v2.result).toEqual({ pares: 3 });
    const novos = await paresDoGrupo(g.grupoId);
    expect(novos).toHaveLength(3);
    expect(novos.some((p) => antigos.includes(p.id))).toBe(false);
    expect((await lerSorteio(sid))!.pares).toHaveLength(0);
    expect((await lerGrupo(g.grupoId))!.rodadaAtual).toBe(2);
  });

  test("rodada inválida → failed RODADA_INVALIDA, chave liberada, grupo intocado", async () => {
    const g = await grupoCom(3);
    // A regra recusa o organizador: o pedido sai pelo admin.
    const v = await enviar().como({ db: admin }, { grupo: g.grupoId, rodada: 2 });
    expect(v.status).toBe("failed");
    expect(v.error).toEqual({ code: "RODADA_INVALIDA", message: "Rodada inválida" });
    expect((await lerSorteio(v.id!))!.chave).toBe(`${g.grupoId}:2:erro:${v.id}`);
    expect((await lerGrupo(g.grupoId))!.status).toBe("aberto");
  });

  test("restrições impossíveis → failed RESTRICOES_IMPOSSIVEIS com a mensagem do domínio, sem pares", async () => {
    const g = await grupoCom(3);
    const [a, b, c] = g.participantes as [string, string, string];
    await restringir(g, a, b);
    await restringir(g, b, c);
    const v = await enviar().como(g.org, { grupo: g.grupoId, rodada: 1 });
    expect(v.status).toBe("failed");
    expect(v.error).toEqual({ code: "RESTRICOES_IMPOSSIVEIS", message: "As restrições tornam o sorteio impossível" });
    expect((await lerSorteio(v.id!))!.chave).toBe(`${g.grupoId}:1:erro:${v.id}`);
    expect(await paresDoGrupo(g.grupoId)).toHaveLength(0);
    expect((await lerGrupo(g.grupoId))!.status).toBe("aberto");
  });

  test("menos de 3 participantes → failed POUCOS_PARTICIPANTES, chave liberada, sem pares", async () => {
    const g = await grupoCom(2);
    const v = await enviar().como(g.org, { grupo: g.grupoId, rodada: 1 });
    expect(v.status).toBe("failed");
    expect(v.error).toEqual({ code: "POUCOS_PARTICIPANTES", message: "São necessários pelo menos 3 participantes" });
    expect((await lerSorteio(v.id!))!.chave).toBe(`${g.grupoId}:1:erro:${v.id}`);
    expect(await paresDoGrupo(g.grupoId)).toHaveLength(0);
    expect((await lerGrupo(g.grupoId))!.status).toBe("aberto");
  });

  test("grupo encerrado → failed GRUPO_ENCERRADO, grupo intocado", async () => {
    const g = await grupoCom(3);
    await admin.transact(admin.tx.grupos[g.grupoId]!.update({ status: "encerrado" }));
    // A regra recusa o organizador com o grupo encerrado: o pedido sai pelo admin.
    const v = await enviar().como({ db: admin }, { grupo: g.grupoId, rodada: 1 });
    expect(v.status).toBe("failed");
    expect(v.error).toEqual({ code: "GRUPO_ENCERRADO", message: "O grupo foi encerrado." });
    expect(await paresDoGrupo(g.grupoId)).toHaveLength(0);
    const grupo = (await lerGrupo(g.grupoId))!;
    expect(grupo.status).toBe("encerrado");
    expect(grupo.rodadaAtual).toBe(0);
  });

  test("restrição citando participante removido é ignorada: sorteia com os ativos", async () => {
    const g = await grupoCom(5);
    const [a, b, c, , d] = g.participantes as [string, string, string, string, string];
    await restringir(g, a, d);
    await restringir(g, b, c);
    await admin.transact(admin.tx.participantes[d]!.update({ removido: true }));
    const v = await enviar().como(g.org, { grupo: g.grupoId, rodada: 1 });
    expect(v.status).toBe("done");
    expect(v.result).toEqual({ pares: 4 });
    const pares = await paresDoGrupo(g.grupoId);
    expect(pares.some((p) => (p.doador!.id === b && p.receptor!.id === c) || (p.doador!.id === c && p.receptor!.id === b))).toBe(false);
  });

  test("(Foco 3) grupo apagado durante o carregar → nenhum sorteio com o id, nenhuma falha terminal", async () => {
    const g = await grupoCom(3);
    let apagado = false;
    const env = enviar(
      dbCom({
        antes: async (passo) => {
          if (passo !== "carregar" || apagado) return;
          apagado = true;
          await g.org.db.transact(g.org.db.tx.grupos[g.grupoId]!.delete());
        },
      }),
    );
    const v = await env.como(g.org, { grupo: g.grupoId, rodada: 1 });
    expect(apagado).toBe(true);
    expect(v.status).toBeNull();
    expect(await lerSorteio(v.id!)).toBeUndefined();
    expect(env.logs.some((l) => l.ev === "ic.terminal" && l.f.status === "failed")).toBe(false);
    expect(env.logs.some((l) => l.ev === "ic.gone")).toBe(true);
    expect(await lerGrupo(g.grupoId)).toBeUndefined();
    expect(await paresDoGrupo(g.grupoId)).toHaveLength(0);
  });

  test("(R3) organizador apaga um participante entre carregar e gravarPares → failed PARTICIPANTES_MUDARAM, sem pares", async () => {
    const g = await grupoCom(4);
    let apagou = false;
    const env = enviar(
      dbCom({
        antes: async (passo) => {
          if (passo !== "gravarPares" || apagou) return;
          apagou = true;
          await g.org.db.transact(g.org.db.tx.participantes[g.participantes[3]!]!.delete());
        },
      }),
    );
    const v = await env.como(g.org, { grupo: g.grupoId, rodada: 1 });
    expect(apagou).toBe(true);
    expect(v.status).toBe("failed");
    expect(v.error).toEqual({ code: "PARTICIPANTES_MUDARAM", message: "Os participantes mudaram durante o sorteio. Tente de novo." });
    expect((await lerSorteio(v.id!))!.chave).toBe(`${g.grupoId}:1:erro:${v.id}`);
    expect(await paresDoGrupo(g.grupoId)).toHaveLength(0);
    const grupo = (await lerGrupo(g.grupoId))!;
    expect(grupo.status).toBe("aberto");
    expect(grupo.rodadaAtual).toBe(0);
  });

  test("resposta do done perdida (aplicado, mas o motor vê erro) → done, pares gravados uma vez", async () => {
    const g = await grupoCom(4);
    let perdeu = 0;
    const env = enviar(
      dbCom({
        transact: async (real, chunks) => {
          const r = await real(chunks as never);
          // A transação do done é a que cria pares; a primeira resposta "se perde".
          if (perdeu === 0 && JSON.stringify(chunks).includes('"pares"')) {
            perdeu++;
            throw new Error("resposta perdida");
          }
          return r;
        },
      }),
    );
    const v = await env.como(g.org, { grupo: g.grupoId, rodada: 1 });
    expect(perdeu).toBe(1);
    expect(v.status).toBe("done");
    expect(v.result).toEqual({ pares: 4 });
    const pares = await paresDoGrupo(g.grupoId);
    expect(pares).toHaveLength(4);
    expect(new Set(pares.map((p) => p.doador!.id)).size).toBe(4);
    expect((await lerSorteio(v.id!))!.pares).toHaveLength(4);
  });
});
