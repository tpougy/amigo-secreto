// As lógicas dos crons (worker/crons.ts) direto, contra o app de TESTE do Instant (sem worker).
// Cada teste confere só os próprios ids.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { id } from "@instantdb/admin";
import { adminTeste, criarGrupoTeste, criarUsuario, limparTudo, novoPrefixo, type Usuario } from "@amigo/instant/teste";
import { contarGrupos, estatisticas, LOTE, limparHistorico, loteHistorico, reprocessar, reprocessarExclusoes } from "./crons";

setDefaultTimeout(60_000);

const PREFIXO = novoPrefixo("worker-crons");
const admin = adminTeste();
const DIA = 24 * 60 * 60 * 1000;

afterAll(async () => {
  await limparTudo(PREFIXO);
});

describe("declarações", () => {
  test("nomes e agendas de antes", () => {
    expect(limparHistorico.name).toBe("limpar-historico");
    expect(estatisticas.name).toBe("atualizar-estatisticas");
    expect(reprocessarExclusoes.name).toBe("reprocessar-exclusoes");
  });
});

describe("limpar-historico (loteHistorico)", () => {
  const steps: string[] = [];
  const runs: string[] = [];

  afterAll(async () => {
    await admin.transact([
      ...steps.map((s) => admin.tx.icSteps[s]!.delete()),
      ...runs.map((r) => admin.tx.icRuns[r]!.delete()),
    ]);
  });

  async function step(diasAtras: number, agora: number) {
    const sid = id();
    steps.push(sid);
    await admin.transact(
      admin.tx.icSteps[sid]!.create({
        key: `${PREFIXO}:${sid}`,
        runKey: `${PREFIXO}:run`,
        owner: "teste",
        name: "passo",
        createdAt: agora - diasAtras * DIA,
      }),
    );
    return sid;
  }

  async function run(status: string, diasAtras: number, agora: number) {
    const rid = id();
    runs.push(rid);
    const quando = agora - diasAtras * DIA;
    await admin.transact(
      admin.tx.icRuns[rid]!.create({
        key: `${PREFIXO}:${rid}`,
        name: `${PREFIXO}-cron`,
        scheduledFor: quando,
        status,
        availableAt: quando,
        attempts: 1,
        createdAt: quando,
        ...(status === "running" ? {} : { finishedAt: quando }),
      }),
    );
    return rid;
  }

  const existe = async (entidade: "icSteps" | "icRuns", rid: string) =>
    ((await admin.query({ [entidade]: { $: { where: { id: rid } } } } as never)) as Record<string, unknown[]>)[entidade]!
      .length === 1;

  test("apaga icSteps de 31 dias e runs encerrados antigos; mantém os de 29 dias e o run aberto", async () => {
    const agora = Date.now();
    const velho = await step(31, agora);
    const novo = await step(29, agora);
    const runVelho = await run("done", 31, agora);
    const runFalhoVelho = await run("failed", 31, agora);
    const runNovo = await run("done", 29, agora);
    const runAberto = await run("running", 31, agora);

    // Lotes até esvaziar (o app de teste pode ter outros registros antigos).
    let r: Awaited<ReturnType<typeof loteHistorico>>;
    do {
      r = await loteHistorico(admin, agora);
      expect(r.ops.length).toBeLessThanOrEqual(LOTE);
      if (r.ops.length) await admin.transact(r.ops as never);
    } while (r.ops.length === LOTE);

    expect(await existe("icSteps", velho)).toBe(false);
    expect(await existe("icSteps", novo)).toBe(true);
    expect(await existe("icRuns", runVelho)).toBe(false);
    expect(await existe("icRuns", runFalhoVelho)).toBe(false);
    expect(await existe("icRuns", runNovo)).toBe(true);
    expect(await existe("icRuns", runAberto)).toBe(true);
  });

  test("respeita o tamanho do lote", async () => {
    const agora = Date.now();
    await step(40, agora);
    await step(40, agora);
    const r = await loteHistorico(admin, agora, 1);
    expect(r.ops).toHaveLength(1);
    expect(r.steps).toBe(1);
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
