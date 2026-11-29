// Suíte das travas (`locks: "grupo"` de `sorteio` e `reabertura`): enquanto um desses commands
// está aberto (`pending`/`running`), o cliente não muda o que ele usa no grupo (participantes,
// restrições, status do grupo). Roda contra o app de TESTE (amigo-secreto-teste). Ver
// pacotes/instant/perms.ts (`semCommandAberto`).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { id } from "@instantdb/admin";
import {
  adminTeste,
  criarGrupoTeste,
  criarUsuario,
  entrar,
  erroDe,
  limparTudo,
  novoPrefixo,
  tipoErro,
  type Usuario,
} from "./instant-teste";

setDefaultTimeout(30_000);

const PREFIXO = novoPrefixo("perm-locks");
const admin = adminTeste();

type Cenario = {
  O: Usuario;
  C: Usuario; // dono de pC
  N: Usuario; // chega pelo código enquanto o command está aberto
  grupoId: string;
  codigo: string;
  pA: string;
  pB: string;
  pC: string;
};

async function cenario(): Promise<Cenario> {
  const [O, A, B, C, N] = await Promise.all(Array.from({ length: 5 }, () => criarUsuario(PREFIXO)));
  const g = await criarGrupoTeste(O!);
  await entrar(O!, g.grupoId, g.codigo);
  const pA = await entrar(A!, g.grupoId, g.codigo);
  const pB = await entrar(B!, g.grupoId, g.codigo);
  const pC = await entrar(C!, g.grupoId, g.codigo);
  return { O: O!, C: C!, N: N!, grupoId: g.grupoId, codigo: g.codigo, pA, pB, pC };
}

async function esperarNegado(p: Promise<unknown>) {
  expect(tipoErro(await erroDe(p))).toBe("permission-denied");
}

const removerA = (c: Cenario) =>
  c.O.db.transact(c.O.db.tx.participantes[c.pA]!.update({ removido: true, removidoNaRodada: 0 }));

const criarRestricao = (c: Cenario) =>
  c.O.db.transact(
    c.O.db.tx.restricoes[id()]!.create({}).link({ grupo: c.grupoId, participanteA: c.pB, participanteB: c.pC }),
  );

const encerrar = (c: Cenario) => c.O.db.transact(c.O.db.tx.grupos[c.grupoId]!.update({ status: "encerrado" }));

/**
 * As operações que mexem no sorteio (organizador, membro e recém-chegado): recusadas com o command aberto,
 * aceitas depois que o admin (o worker) o marca `done`.
 */
async function conferirTrava(c: Cenario, marcarDone: () => Promise<unknown>) {
  await esperarNegado(removerA(c));
  await esperarNegado(criarRestricao(c));
  await esperarNegado(entrar(c.N, c.grupoId, c.codigo));
  await esperarNegado(encerrar(c));
  // Sair do grupo (delete do próprio participante) também espera.
  await esperarNegado(c.C.db.transact(c.C.db.tx.participantes[c.pC]!.delete()));
  // O que não mexe no sorteio segue livre.
  await c.C.db.transact(c.C.db.tx.participantes[c.pC]!.update({ apelido: "novo apelido" }));

  await marcarDone();

  await criarRestricao(c);
  await removerA(c);
  await entrar(c.N, c.grupoId, c.codigo);
  await encerrar(c);
}

afterAll(async () => {
  await limparTudo(PREFIXO);
});

describe("trava do sorteio", () => {
  let c: Cenario;
  let s: string;
  beforeAll(async () => {
    c = await cenario();
    s = id();
    await admin.transact(
      admin.tx.sorteios[s]!
        .create({ status: "pending", attempts: 0, rodada: 1, chave: `${c.grupoId}:1`, createdAt: Date.now() })
        .link({ grupo: c.grupoId }),
    );
  });

  test("com sorteio pending: remover, restringir, entrar e encerrar são recusados; depois do done, aceitos", async () => {
    await conferirTrava(c, () =>
      admin.transact(admin.tx.sorteios[s]!.update({ status: "done", attempts: 1, finishedAt: Date.now() })),
    );
  });
});

describe("trava da reabertura", () => {
  let c: Cenario;
  let r: string;
  beforeAll(async () => {
    c = await cenario();
    r = id();
    await admin.transact(
      admin.tx.reaberturas[r]!
        .create({ status: "running", attempts: 1, createdAt: Date.now() })
        .link({ grupo: c.grupoId }),
    );
  });

  test("com reabertura running: remover, restringir, entrar e encerrar são recusados; depois do done, aceitos", async () => {
    await conferirTrava(c, () =>
      admin.transact(admin.tx.reaberturas[r]!.update({ status: "done", finishedAt: Date.now() })),
    );
  });
});

describe("apagar o grupo com um command aberto", () => {
  // O servidor confere o `delete` dos filhos apagados em cascata; por isso o `delete` do
  // organizador em `participantes` (e em `restricoes`) fica fora da trava (ver perms.ts).
  test("o organizador apaga o grupo com sorteio pending (o sorteio vai junto)", async () => {
    const c = await cenario();
    await criarRestricao(c);
    const s = id();
    await admin.transact(
      admin.tx.sorteios[s]!
        .create({ status: "pending", attempts: 0, rodada: 1, chave: `${c.grupoId}:1`, createdAt: Date.now() })
        .link({ grupo: c.grupoId }),
    );
    await c.O.db.transact(c.O.db.tx.grupos[c.grupoId]!.delete());
    const q = await admin.query({ grupos: { $: { where: { id: c.grupoId } } }, sorteios: { $: { where: { id: s } } } });
    expect(q.grupos).toEqual([]);
    expect(q.sorteios).toEqual([]);
  });
});
