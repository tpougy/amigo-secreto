// Handler `exclusao-conta` (v2): `testCommand` contra o app de TESTE e `runCommand` (motor real,
// MemoryStore, relógio simulado). Sem worker do mesmo app no ar; cada teste confere só os
// próprios ids.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { id } from "@instantdb/admin";
import { MemoryStore, runCommand, testCommand } from "instant-commands/testing";
import { APELIDO_REMOVIDO, caminhoCapa } from "@amigo/dominio";
import schema from "@amigo/instant";
import { adminTeste, criarGrupoTeste, criarUsuario, entrar, limparTudo, novoPrefixo, simularWorker, type Usuario } from "@amigo/instant/teste";
import { exclusaoConta, fatia } from "./exclusaoConta";

setDefaultTimeout(60_000);

const PREFIXO = novoPrefixo("worker-exclusao");
const admin = adminTeste();
const VAZIO = { anonimizadas: 0, semRefazer: 0, apagadas: 0, grupos: 0 };

afterAll(async () => {
  await limparTudo(PREFIXO);
});

/** O participante responde o primeiro campo de perfil do grupo. */
async function responder(u: Usuario, participanteId: string, grupoId: string): Promise<string> {
  const { campos } = await admin.query({ campos: { $: { where: { "grupo.id": grupoId } } } });
  const respostaId = id();
  await u.db.transact(
    u.db.tx.respostas[respostaId]!
      .create({ valor: "segredo", chave: `${participanteId}:${campos[0]!.id}` })
      .link({ participante: participanteId, campo: campos[0]!.id }),
  );
  return respostaId;
}

/** Um `s.db` falso sem nenhuma conta (plano vazio); `deleteUser` configurável. */
function dbFalso(deleteUser: () => Promise<void> = async () => {}) {
  return { query: async () => ({ $users: [] }), auth: { deleteUser } };
}

describe("handler exclusao-conta (testCommand)", () => {
  test("apaga a conta: participações, grupos organizados e $users; pedido done com o resumo", async () => {
    const [x, o] = await Promise.all([criarUsuario(PREFIXO), criarUsuario(PREFIXO)]);
    // Grupo sorteado de O (X participa): X vira "Participante removido".
    const g1 = await criarGrupoTeste(o, { organizadorParticipa: true });
    const pX = await entrar(x, g1.grupoId, g1.codigo);
    const pY = await entrar(await criarUsuario(PREFIXO), g1.grupoId, g1.codigo);
    const rX = await responder(x, pX, g1.grupoId);
    const pO = (await admin.query({ participantes: { $: { where: { chave: `${g1.grupoId}:${o.id}` } } } })).participantes[0]!.id;
    const sorteioId = id();
    await admin.transact(
      admin.tx.sorteios[sorteioId]!
        .create({ status: "pending", attempts: 0, rodada: 1, chave: `${g1.grupoId}:1`, createdAt: Date.now() })
        .link({ grupo: g1.grupoId }),
    );
    await simularWorker(admin, sorteioId, [
      { doador: pO, receptor: pX },
      { doador: pX, receptor: pY },
      { doador: pY, receptor: pO },
    ]);
    // Grupo aberto de O: a participação de X é apagada.
    const g2 = await criarGrupoTeste(o);
    const pXAberto = await entrar(x, g2.grupoId, g2.codigo);
    const rXAberto = await responder(x, pXAberto, g2.grupoId);
    // Grupo que X organiza, com capa.
    const g3 = await criarGrupoTeste(x, { organizadorParticipa: true });
    const capa = await admin.storage.uploadFile(caminhoCapa(g3.grupoId), Buffer.from([0xff, 0xd8, 0xff, 0xd9]), {
      contentType: "image/jpeg",
    });
    await admin.transact(admin.tx.grupos[g3.grupoId]!.link({ capa: capa.data.id }));

    // O pedido sai como X (regras); a vista final é lida como admin: depois que o `$users` some,
    // uma consulta como X é recusada (`record-not-found: app-user`).
    const comoX = { transact: (c: unknown) => x.db.transact(c as never), query: (q: unknown) => admin.query(q as never) };
    const v = await testCommand(schema, [exclusaoConta], admin).as({ db: comoX }).send("exclusao-conta", { usuario: x.id });
    expect(v.status).toBe("done");
    expect(v.result).toEqual({ anonimizadas: 1, semRefazer: 0, apagadas: 1, grupos: 1 });
    expect(v.error).toBeNull();

    expect((await admin.query({ $users: { $: { where: { id: x.id } } } })).$users).toEqual([]);
    const r = await admin.query({
      participantes: {
        $: { where: { id: { $in: [pX, pXAberto] } } },
        usuario: {},
        respostas: {},
        doando: {},
        recebidoDe: {},
      },
      respostas: { $: { where: { id: { $in: [rX, rXAberto] } } } },
      grupos: { $: { where: { id: { $in: [g1.grupoId, g2.grupoId, g3.grupoId] } } } },
      $files: { $: { where: { path: caminhoCapa(g3.grupoId) } } },
    });
    expect(r.participantes.map((q) => q.id)).toEqual([pX]);
    const anon = r.participantes[0]!;
    expect(anon.removido).toBe(true);
    expect(anon.removidoNaRodada).toBe(1);
    expect(anon.apelido).toBe(APELIDO_REMOVIDO);
    expect(anon.usuario).toBeFalsy();
    expect(anon.respostas).toEqual([]);
    // Os pares da rodada continuam: os outros ainda veem quem tiraram.
    expect(anon.doando).toBeTruthy();
    expect(anon.recebidoDe).toBeTruthy();
    expect(r.respostas).toEqual([]);
    expect(r.grupos.map((g) => g.id).sort()).toEqual([g1.grupoId, g2.grupoId].sort());
    expect(r.$files).toEqual([]);
  });
});

/** Operação de banco do `s.db` falso de `contaGrande`. */
type Op = { entity: string; id: string; op: "update" | "delete"; unlink?: Record<string, string> };

/**
 * Uma conta grande em memória: `participacoes` participações em grupos sorteados (uma resposta
 * cada) e `organizados` grupos organizados. O `s.db` falso lê esse estado; o MemoryStore aplica nele
 * as operações de cada commit, para a fatia seguinte replanejar a partir do estado novo.
 */
function contaGrande(usuarioId: string, participacoes: number, organizados: number) {
  const parts = new Map<string, { grupoId: string; respostas: Set<string>; ligado: boolean }>();
  const grupos = new Set<string>();
  for (let k = 0; k < participacoes; k++) parts.set(`p${k}`, { grupoId: `g${k}`, respostas: new Set([`r${k}`]), ligado: true });
  for (let k = 0; k < organizados; k++) grupos.add(`o${k}`);
  const respostas = new Map([...parts.values()].flatMap((p) => [...p.respostas].map((r) => [r, p] as const)));
  let apagouUsuario = false;
  const tx = new Proxy({}, {
    get: (_, entity: string) =>
      new Proxy({}, {
        get: (_, id: string) => ({
          update: () => {
            const op: Op = { entity, id, op: "update" };
            return Object.assign(op, { unlink: (l: Record<string, string>) => Object.assign(op, { unlink: l }) });
          },
          delete: (): Op => ({ entity, id, op: "delete" }),
        }),
      }),
  });
  const db = {
    tx,
    query: async () => ({
      $users: [{
        participacoes: [...parts.entries()].filter(([, p]) => p.ligado).map(([pid, p]) => ({
          id: pid,
          grupo: { id: p.grupoId, status: "sorteado", rodadaAtual: 1, rodadaBase: null },
          respostas: [...p.respostas].map((r) => ({ id: r })),
        })),
        gruposOrganizados: [...grupos].map((g) => ({ id: g })),
      }],
    }),
    auth: { deleteUser: async () => void (apagouUsuario = true) },
  };
  const commits: number[] = [];
  class Store extends MemoryStore {
    override async transact(ops: Parameters<MemoryStore["transact"]>[0]): Promise<void> {
      await super.transact(ops);
      const negocio = ops.flatMap((o) => (o.op === "business" ? [o.chunk as Op] : []));
      if (negocio.length) commits.push(negocio.length);
      for (const c of negocio) {
        if (c.entity === "respostas") respostas.get(c.id)?.respostas.delete(c.id);
        else if (c.entity === "participantes" && c.unlink) parts.get(c.id)!.ligado = false;
        else if (c.entity === "grupos") grupos.delete(c.id);
      }
    }
  }
  return {
    db,
    store: new Store(),
    commits,
    restante: () => ({
      ligadas: [...parts.values()].filter((p) => p.ligado).length,
      respostas: [...parts.values()].reduce((n, p) => n + p.respostas.size, 0),
      grupos: grupos.size,
      apagouUsuario,
    }),
  };
}

describe("handler exclusao-conta (fatias de limparDados)", () => {
  test("plano com mais de 500 operações → fatias limpar:1, limpar:2 de até 450; done com o resumo do plano inteiro", async () => {
    // 300 participações sorteadas × (1 resposta + 1 update) + 10 grupos × (capa + grupo) = 620 operações.
    const usuarioId = id();
    const c = contaGrande(usuarioId, 300, 10);
    const { outcome, store } = await runCommand(exclusaoConta, { usuario: usuarioId }, { db: c.db, store: c.store });
    expect(outcome).toEqual({ kind: "done", result: { anonimizadas: 300, semRefazer: 0, apagadas: 0, grupos: 10 } });
    expect(c.commits).toEqual([450, 170]);
    expect(c.restante()).toEqual({ ligadas: 0, respostas: 0, grupos: 0, apagouUsuario: true });
    const chaves = [...store.steps.values()].map((r) => r.key);
    const tem = (passo: string) => chaves.some((k) => k.endsWith(`:${passo}`));
    expect([tem("limpar:1"), tem("limpar:2"), tem("limpar:3"), tem("apagarUsuario")]).toEqual([true, true, false, true]);
  });

  test("testCommand com fatias de 2 operações: várias fatias, conta e dados apagados", async () => {
    const original = fatia.ops;
    fatia.ops = 2;
    try {
      const [x, o] = await Promise.all([criarUsuario(PREFIXO), criarUsuario(PREFIXO)]);
      // Dois grupos abertos de O (X participa e responde) + dois grupos de X: 2 + 2×2 = 6 operações.
      const ga = await criarGrupoTeste(o);
      const gb = await criarGrupoTeste(o);
      const pa = await entrar(x, ga.grupoId, ga.codigo);
      const pb = await entrar(x, gb.grupoId, gb.codigo);
      const ra = await responder(x, pa, ga.grupoId);
      const [gx1, gx2] = await Promise.all([criarGrupoTeste(x), criarGrupoTeste(x)]);
      const comoX = { transact: (c: unknown) => x.db.transact(c as never), query: (q: unknown) => admin.query(q as never) };
      const v = await testCommand(schema, [exclusaoConta], admin).as({ db: comoX }).send("exclusao-conta", { usuario: x.id });
      expect(v.status).toBe("done");
      expect(v.result).toEqual({ anonimizadas: 0, semRefazer: 0, apagadas: 2, grupos: 2 });
      const r = await admin.query({
        $users: { $: { where: { id: x.id } } },
        participantes: { $: { where: { id: { $in: [pa, pb] } } } },
        respostas: { $: { where: { id: ra } } },
        grupos: { $: { where: { id: { $in: [gx1.grupoId, gx2.grupoId] } } } },
      });
      expect([r.$users.length, r.participantes.length, r.respostas.length, r.grupos.length]).toEqual([0, 0, 0, 0]);
    } finally {
      fatia.ops = original;
    }
  });
});

describe("handler exclusao-conta (runCommand)", () => {
  test("(Foco 4) deleteUser falha 20 vezes dentro do passo → done com o retry long; com 10 tentativas, failed", async () => {
    /** `s.db` falso cujo `deleteUser` lança nas primeiras `n` chamadas. */
    const instavel = (n: number) => {
      let falhas = 0;
      return dbFalso(async () => {
        if (falhas < n) {
          falhas++;
          throw new Error("auth fora");
        }
      });
    };
    const t0 = Date.now();
    const { outcome, store } = await runCommand(exclusaoConta, { usuario: id() }, { db: instavel(20) });
    expect(outcome).toEqual({ kind: "done", result: VAZIO });
    const [row] = [...store.commands.values()] as (Record<string, unknown> & { status: string })[];
    expect(row!.status).toBe("done");
    // As falhas no passo contam tentativa: passou do limite do "default" (10).
    expect(row!.attempts as number).toBeGreaterThan(10);
    // Backoff 1 s → 60 s no relógio simulado (minutos), sem espera real.
    expect(store.now() - t0).toBeGreaterThan(10 * 60_000);
    expect(Date.now() - t0).toBeLessThan(5_000);

    // Mesma situação com 10 tentativas (o limite do "default"): esgota e termina failed.
    const curto = { ...exclusaoConta, retry: { ...exclusaoConta.retry, maximumAttempts: 10 } };
    const r = await runCommand(curto, { usuario: id() }, { db: instavel(20) });
    expect(r.outcome).toEqual({ kind: "failed", code: "UNEXPECTED" });
  });

  test("usuário que já não existe (reexecução) → done com o resumo vazio", async () => {
    // `s.db` real: a conta não existe, o plano é vazio e `deleteUser` de id inexistente é ignorado.
    const { outcome } = await runCommand(exclusaoConta, { usuario: id() }, { db: admin });
    expect(outcome).toEqual({ kind: "done", result: VAZIO });
  });

  test("pedido sem usuário ligado (o $users sumiu) → done com o resumo vazio, sem deleteUser", async () => {
    let chamou = false;
    const { outcome } = await runCommand(exclusaoConta, {} as never, {
      db: dbFalso(async () => {
        chamou = true;
      }),
    });
    expect(outcome).toEqual({ kind: "done", result: VAZIO });
    expect(chamou).toBe(false);
  });

  test("auth.deleteUser falha além do retry → failed UNEXPECTED (o reprocessamento diário cria outro)", async () => {
    const { outcome, store } = await runCommand(exclusaoConta, { usuario: id() }, {
      db: dbFalso(async () => {
        throw new Error("auth fora");
      }),
    });
    expect(outcome).toEqual({ kind: "failed", code: "UNEXPECTED" });
    const [row] = [...store.commands.values()] as (Record<string, unknown> & { status: string })[];
    expect(row!.error).toBe("Não foi possível apagar a conta.");
  });
});
