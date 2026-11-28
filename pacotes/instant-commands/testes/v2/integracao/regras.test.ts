// Generated rules (`perms()`) against the real server (v2 test app). Run testes/v2/push-app-teste.sh
// after changing testes/v2/app/*.
import { afterAll, describe, expect, test } from "bun:test";
import { id as newId } from "@instantdb/admin";
import { uniqueValue } from "../../../src/schema";
import { sortear } from "../app/schema";
import { adminIC2, criarUsuarioIC2, novoPrefixo } from "../helpers";

const prefixo = novoPrefixo("regras");
const admin = adminIC2() as any;
const grupos: string[] = [];

async function grupoDe(organizador: string): Promise<string> {
  const g = newId();
  grupos.push(g);
  await admin.transact(admin.tx.grupos[g].create({ titulo: `${prefixo}-grupo`, status: "aberto" }).link({ organizador }));
  return g;
}

function pedido(db: any, grupo: string, rodada: number, over: Record<string, unknown> = {}) {
  const sid = newId();
  const data = {
    status: "pending",
    createdAt: Date.now(),
    attempts: 0,
    rodada,
    chave: uniqueValue(sortear, { grupo, rodada }),
    ...over,
  };
  return { sid, run: () => db.transact(db.tx.sorteios[sid].create(data).link({ grupo })) };
}

async function recusa(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as any).body?.type ?? (e as Error).message;
  }
  throw new Error("expected a refusal");
}

afterAll(async () => {
  // Cascade removes sorteios/participantes linked to the groups.
  if (grupos.length) await admin.transact(grupos.map((g) => admin.tx.grupos[g].delete()));
}, 30_000);

describe("perms() on the server", () => {
  test("the organizer creates sortear with the right key", async () => {
    const org = await criarUsuarioIC2(prefixo);
    const g = await grupoDe(org.id);
    const p = pedido(org.db, g, 1);
    await p.run();
    const r = await admin.query({ sorteios: { $: { where: { id: p.sid } } } });
    expect(r.sorteios[0]?.chave).toBe(`${g}:1`);
  }, 30_000);

  test("a wrong key is refused", async () => {
    const org = await criarUsuarioIC2(prefixo);
    const g = await grupoDe(org.id);
    const msg = await recusa(pedido(org.db, g, 1, { chave: `${g}:2` }).run());
    expect(msg).toBe("permission-denied");
  }, 30_000);

  test("status running from the client is refused", async () => {
    const org = await criarUsuarioIC2(prefixo);
    const g = await grupoDe(org.id);
    expect(await recusa(pedido(org.db, g, 1, { status: "running" }).run())).toBe("permission-denied");
  }, 30_000);

  test("availableAt set by the client is refused", async () => {
    const org = await criarUsuarioIC2(prefixo);
    const g = await grupoDe(org.id);
    expect(await recusa(pedido(org.db, g, 1, { availableAt: Date.now() }).run())).toBe("permission-denied");
  }, 30_000);

  test("a second request for the same round is record-not-unique", async () => {
    const org = await criarUsuarioIC2(prefixo);
    const g = await grupoDe(org.id);
    await pedido(org.db, g, 1).run();
    expect(await recusa(pedido(org.db, g, 1).run())).toBe("record-not-unique");
  }, 30_000);

  test("a non-member does not see the command", async () => {
    const org = await criarUsuarioIC2(prefixo);
    const outro = await criarUsuarioIC2(prefixo);
    const g = await grupoDe(org.id);
    const p = pedido(org.db, g, 1);
    await p.run();
    const visto = await org.db.query({ sorteios: { $: { where: { id: p.sid } } } });
    expect(visto.sorteios).toHaveLength(1);
    const naoVisto = await outro.db.query({ sorteios: { $: { where: { id: p.sid } } } });
    expect(naoVisto.sorteios).toHaveLength(0);
  }, 30_000);

  test("no user reads icSteps", async () => {
    const u = await criarUsuarioIC2(prefixo);
    const sid = newId();
    const key = `${prefixo}-${sid}:passo`;
    await admin.transact(
      admin.tx.icSteps[sid].create({ key, runKey: `${prefixo}-${sid}`, owner: "x", name: "passo", createdAt: Date.now() }),
    );
    try {
      const r = await u.db.query({ icSteps: { $: { where: { key } } } });
      expect(r.icSteps).toHaveLength(0);
      expect((await admin.query({ icSteps: { $: { where: { key } } } })).icSteps).toHaveLength(1);
    } finally {
      await admin.transact(admin.tx.icSteps[sid].delete());
    }
  }, 30_000);

  test("semCommandAberto: participantes.create refused while sortear is pending, accepted after done", async () => {
    const org = await criarUsuarioIC2(prefixo);
    const g = await grupoDe(org.id);
    const p = pedido(org.db, g, 1);
    await p.run();
    const entrar = () => org.db.transact(org.db.tx.participantes[newId()].create({ nome: "Ana" }).link({ grupo: g }));
    expect(await recusa(entrar())).toBe("permission-denied");
    await admin.transact(admin.tx.sorteios[p.sid].update({ status: "done", finishedAt: Date.now() }));
    await entrar();
    const r = await admin.query({ participantes: { $: { where: { "grupo.id": g } } } });
    expect(r.participantes).toHaveLength(1);
  }, 30_000);
});
