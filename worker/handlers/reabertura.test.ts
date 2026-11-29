// Handler `reabertura` (v2): `testCommand` contra o app de TESTE (o pedido passa pelas regras, o
// motor roda o handler no processo). Sem worker do mesmo app no ar; cada teste confere só os
// próprios ids.
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { id } from "@instantdb/admin";
import { testCommand } from "instant-commands/testing";
import schema from "@amigo/instant";
import { adminTeste, criarGrupoTeste, criarUsuario, entrar, limparTudo, novoPrefixo, simularWorker, type Usuario } from "@amigo/instant/teste";
import { reabertura } from "./reabertura";

setDefaultTimeout(60_000);

const PREFIXO = novoPrefixo("worker-reabertura");
const admin = adminTeste();
const tc = testCommand(schema, [reabertura], admin);
const MSG_NAO_SORTEADO = "O grupo não está sorteado";

afterAll(async () => {
  await limparTudo(PREFIXO);
});

type Grupo = { grupoId: string; org: Usuario; participantes: string[] };

/** Grupo de `n` participantes (o organizador incluído), ainda aberto. */
async function grupoCom(n: number): Promise<Grupo> {
  const org = await criarUsuario(PREFIXO);
  const g = await criarGrupoTeste(org);
  const participantes = [await entrar(org, g.grupoId, g.codigo)];
  for (let i = 1; i < n; i++) participantes.push(await entrar(await criarUsuario(PREFIXO), g.grupoId, g.codigo));
  return { grupoId: g.grupoId, org, participantes };
}

/** Grupo de `n` sorteado na rodada 1 (o admin faz o papel do worker do sorteio). */
async function grupoSorteado(n: number): Promise<Grupo> {
  const g = await grupoCom(n);
  const sorteioId = id();
  await admin.transact(
    admin.tx.sorteios[sorteioId]!
      .create({ status: "pending", attempts: 0, rodada: 1, chave: `${g.grupoId}:1`, createdAt: Date.now() })
      .link({ grupo: g.grupoId }),
  );
  const pares = g.participantes.map((doador, i) => ({ doador, receptor: g.participantes[(i + 1) % n]! }));
  await simularWorker(admin, sorteioId, pares);
  return g;
}

const lerGrupo = async (grupoId: string) => (await admin.query({ grupos: { $: { where: { id: grupoId } } } })).grupos[0];
const lerReabertura = async (rid: string) => (await admin.query({ reaberturas: { $: { where: { id: rid } } } })).reaberturas[0];
const paresDoGrupo = async (grupoId: string) =>
  (await admin.query({ pares: { $: { where: { "sorteio.grupo.id": grupoId } } } })).pares;

describe("handler reabertura (testCommand)", () => {
  test("reabre o grupo sorteado: done com { pares }, sem pares, grupo aberto, rodadaBase gravada", async () => {
    const g = await grupoSorteado(3);
    expect(await paresDoGrupo(g.grupoId)).toHaveLength(3);
    const v = await tc.as(g.org).send("reabertura", { grupo: g.grupoId });
    expect(v.status).toBe("done");
    expect(v.result).toEqual({ pares: 3 });
    expect(v.error).toBeNull();
    expect(await paresDoGrupo(g.grupoId)).toHaveLength(0);
    const grupo = (await lerGrupo(g.grupoId))!;
    expect(grupo.status).toBe("aberto");
    expect(grupo.rodadaAtual).toBe(1);
    expect(grupo.rodadaBase).toBe(1);
  });

  test("irmã aberta vira failed GRUPO_NAO_SORTEADO na mesma transação do done", async () => {
    const g = await grupoSorteado(3);
    // Duplo clique: uma irmã `pending` já existe (criada pelo admin, sem rodar).
    const irma = id();
    await admin.transact(
      admin.tx.reaberturas[irma]!.create({ status: "pending", attempts: 0, createdAt: Date.now() }).link({ grupo: g.grupoId }),
    );
    // A regra recusa o organizador com uma reabertura aberta (lock): esta sai pelo admin.
    const v = await tc.as({ db: admin }).send("reabertura", { grupo: g.grupoId });
    expect(v.status).toBe("done");
    const r = (await lerReabertura(irma))!;
    expect(r.status).toBe("failed");
    expect(r.errorCode).toBe("GRUPO_NAO_SORTEADO");
    expect(r.error).toBe(MSG_NAO_SORTEADO);
    expect(typeof r.finishedAt).toBe("number");
    expect(await paresDoGrupo(g.grupoId)).toHaveLength(0);
  });

  test("grupo não sorteado → failed GRUPO_NAO_SORTEADO, grupo intocado", async () => {
    const g = await grupoCom(3);
    // A regra recusa o organizador com o grupo aberto: o pedido sai pelo admin.
    const v = await tc.as({ db: admin }).send("reabertura", { grupo: g.grupoId });
    expect(v.status).toBe("failed");
    expect(v.error).toEqual({ code: "GRUPO_NAO_SORTEADO", message: MSG_NAO_SORTEADO });
    const grupo = (await lerGrupo(g.grupoId))!;
    expect(grupo.status).toBe("aberto");
    expect(grupo.rodadaBase ?? null).toBeNull();
  });

  test("sorteio aberto no grupo → failed SORTEIO_EM_ANDAMENTO, pares intocados", async () => {
    const g = await grupoSorteado(3);
    await admin.transact(
      admin.tx.sorteios[id()]!
        .create({ status: "running", attempts: 1, rodada: 2, chave: `${g.grupoId}:2`, createdAt: Date.now() })
        .link({ grupo: g.grupoId }),
    );
    const v = await tc.as({ db: admin }).send("reabertura", { grupo: g.grupoId });
    expect(v.status).toBe("failed");
    expect(v.error).toEqual({ code: "SORTEIO_EM_ANDAMENTO", message: "Há um sorteio em andamento" });
    expect(await paresDoGrupo(g.grupoId)).toHaveLength(3);
    expect((await lerGrupo(g.grupoId))!.status).toBe("sorteado");
  });
});
