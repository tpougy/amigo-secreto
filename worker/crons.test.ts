// As lógicas dos crons (worker/crons.ts) direto, contra o app de TESTE do Instant (sem worker).
// Cada teste confere só os próprios ids.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { id } from "@instantdb/admin";
import { adminTeste, criarGrupoTeste, criarUsuario, limparTudo, novoPrefixo, type Usuario } from "@amigo/instant/teste";
import { contarGrupos, estatisticas, reprocessar, reprocessarExclusoes } from "./crons";

setDefaultTimeout(60_000);

const PREFIXO = novoPrefixo("worker-crons");
const admin = adminTeste();
const DIA = 24 * 60 * 60 * 1000;

afterAll(async () => {
  await limparTudo(PREFIXO);
});

describe("declarações", () => {
  test("nomes e agendas de antes", () => {
    expect(estatisticas.name).toBe("atualizar-estatisticas");
    expect(reprocessarExclusoes.name).toBe("reprocessar-exclusoes");
  });
});

describe("atualizar-estatisticas (contarGrupos)", () => {
  const registro = id();
  let org: Usuario;

  beforeAll(async () => {
    org = await criarUsuario(PREFIXO);
  });

  afterAll(async () => {
    await admin.transact(admin.tx.estatisticas[registro]!.delete());
  });

  test("conta os existentes, soma os novos, ignora e2e- e não diminui com grupo apagado", async () => {
    const inicial = await contarGrupos(admin, registro);

    const g = await criarGrupoTeste(org, { titulo: `${PREFIXO} contado` });
    await criarGrupoTeste(org, { titulo: `e2e-${PREFIXO} ignorado` });
    const depois = await contarGrupos(admin, registro);
    expect(depois.gruposOrganizados).toBe(inicial.gruposOrganizados + 1);

    await admin.transact(admin.tx.grupos[g.grupoId]!.delete());
    const aposApagar = await contarGrupos(admin, registro);
    expect(aposApagar.gruposOrganizados).toBe(depois.gruposOrganizados);

    const { estatisticas: e } = await admin.query({ estatisticas: { $: { where: { id: registro } } } });
    expect(e[0]?.gruposOrganizados).toBe(aposApagar.gruposOrganizados);
  });
});

describe("reprocessar-exclusoes (reprocessar)", () => {
  const criados: string[] = [];

  afterAll(async () => {
    if (criados.length) await admin.transact(criados.map((p) => admin.tx.pedidosExclusao[p]!.delete()));
  });

  async function pedido(usuarioId: string, status: "pending" | "running" | "done" | "failed" | "scheduled") {
    const pid = id();
    criados.push(pid);
    const fim = status === "failed" || status === "done";
    await admin.transact(
      admin.tx.pedidosExclusao[pid]!
        .create({
          status,
          attempts: status === "failed" ? 3 : 0,
          createdAt: Date.now(),
          ...(status === "failed" ? { errorCode: "UNEXPECTED" } : {}),
          ...(fim ? { finishedAt: Date.now() } : {}),
        })
        .link({ usuario: usuarioId }),
    );
    return pid;
  }

  const pedidosDe = async (usuarioId: string) =>
    (await admin.query({ pedidosExclusao: { $: { where: { "usuario.id": usuarioId } } } })).pedidosExclusao;

  test("cria um pedido novo pending (campos padrão) para usuário com 1 failed e nada aberto", async () => {
    const u = await criarUsuario(PREFIXO);
    await pedido(u.id, "failed");
    const r = await reprocessar(admin);
    expect(r.criados).toBeGreaterThanOrEqual(1);
    const ps = await pedidosDe(u.id);
    expect(ps).toHaveLength(2);
    const novo = ps.find((p) => p.status === "pending")!;
    criados.push(novo.id);
    expect(novo.attempts).toBe(0);
    expect(new Date(novo.createdAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(novo.finishedAt ?? null).toBeNull();
    expect(novo.errorCode ?? null).toBeNull();
    const { pedidosExclusao } = await admin.query({ pedidosExclusao: { $: { where: { id: novo.id } }, usuario: {} } });
    expect(pedidosExclusao[0]!.usuario?.id).toBe(u.id);
    // Rodar de novo não cria outro: agora há um pending.
    await reprocessar(admin);
    expect(await pedidosDe(u.id)).toHaveLength(2);
  });

  test("não cria se o usuário já tem pedido pending, scheduled, running ou done", async () => {
    const abertos = ["pending", "scheduled", "running", "done"] as const;
    const us = await Promise.all(abertos.map(() => criarUsuario(PREFIXO)));
    for (const [i, u] of us.entries()) {
      await pedido(u.id, "failed");
      await pedido(u.id, abertos[i]!);
    }
    await reprocessar(admin);
    for (const u of us) expect(await pedidosDe(u.id)).toHaveLength(2);
  });

  test("desiste com 3 failed", async () => {
    const u = await criarUsuario(PREFIXO);
    for (let i = 0; i < 3; i++) await pedido(u.id, "failed");
    const r = await reprocessar(admin);
    expect(r.desistiu).toBeGreaterThanOrEqual(1);
    const ps = await pedidosDe(u.id);
    expect(ps).toHaveLength(3);
    expect(ps.every((p) => p.status === "failed")).toBe(true);
  });

  test("ignora failed cujo usuário não existe mais", async () => {
    const u = await criarUsuario(PREFIXO);
    const pid = await pedido(u.id, "failed");
    await admin.auth.deleteUser({ id: u.id });
    // Guarda o que `reprocessar` escreve: nenhuma escrita pode citar este usuário.
    const escritas: string[] = [];
    const espiao = new Proxy(admin, {
      get(t, k) {
        const v = Reflect.get(t, k, t);
        if (k === "transact") {
          return (chunks: unknown) => {
            escritas.push(JSON.stringify(chunks));
            return t.transact(chunks as never);
          };
        }
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    await reprocessar(espiao);
    expect(escritas.filter((e) => e.includes(u.id))).toEqual([]);
    const { pedidosExclusao } = await admin.query({ pedidosExclusao: { $: { where: { id: pid } }, usuario: {} } });
    expect(pedidosExclusao).toHaveLength(1);
    expect(pedidosExclusao[0]!.usuario).toBeFalsy();
  });
});
