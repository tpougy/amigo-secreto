// Handler `exclusao-conta` (v2): `testCommand` contra o app de TESTE e `runCommand` (motor real,
// MemoryStore, relógio simulado). Sem worker do mesmo app no ar; cada teste confere só os
// próprios ids.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { id } from "@instantdb/admin";
import { runCommand, testCommand } from "instant-commands/testing";
import { APELIDO_REMOVIDO, caminhoCapa } from "@amigo/dominio";
import schema from "@amigo/instant";
import { adminTeste, criarGrupoTeste, criarUsuario, entrar, limparTudo, novoPrefixo, simularWorker, type Usuario } from "@amigo/instant/teste";
import { exclusaoConta } from "./exclusaoConta";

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

describe("handler exclusao-conta (runCommand)", () => {
  test("(Foco 4) deleteUser falha 20 vezes dentro do passo → done com retry longo; com 10 tentativas, failed", async () => {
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
    // As falhas no passo contam tentativa: passou do limite do "padrao" (10).
    expect(row!.attempts as number).toBeGreaterThan(10);
    // Backoff 1 s → 60 s no relógio simulado (minutos), sem espera real.
    expect(store.now() - t0).toBeGreaterThan(10 * 60_000);
    expect(Date.now() - t0).toBeLessThan(5_000);

    // Mesma situação com 10 tentativas (o limite do "padrao"): esgota e termina failed.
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
