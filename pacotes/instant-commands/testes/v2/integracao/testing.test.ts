// `testCommand` against the v2 test app: the user's send goes through the rules, the engine runs the handler
// on the server, and the view is read back as that user.
import { afterAll, describe, expect, test } from "bun:test";
import { id as newId } from "@instantdb/admin";
import { handler, type Passo } from "../../../src/admin";
import { testCommand } from "../../../src/admin/testing";
import schema, { reabrir, sortear } from "../app/schema";
import "../app/worker-register";
import { adminIC2, criarUsuarioIC2, novoPrefixo } from "../helpers";

const prefixo = novoPrefixo("testing");
const admin = adminIC2() as any;
const grupos: string[] = [];
const usuarios: string[] = [];

afterAll(async () => {
  if (grupos.length) await admin.transact(grupos.map((g) => admin.tx.grupos[g].delete()));
  for (const id of usuarios) await admin.auth.deleteUser({ id });
}, 30_000);

async function carregar(s: Passo<typeof sortear>, grupo: string) {
  const { grupos } = await s.db.query({ grupos: { $: { where: { id: grupo } }, participantes: {} } });
  const g = grupos[0];
  if (!g) return s.fail("GRUPO_INEXISTENTE");
  if (g.status === "encerrado") return s.fail("GRUPO_ENCERRADO");
  return { grupoId: g.id, n: g.participantes.length };
}

function gravar(s: Passo<typeof sortear>, c: { grupoId: string; n: number }) {
  return s.done([s.db.tx.grupos[c.grupoId]!.update({ status: "sorteado" }, { upsert: false })], { pares: c.n });
}

const sorteio = handler(sortear, {
  retry: { maximumAttempts: 3, initialInterval: "200ms" },
  steps: { carregar, gravar },
  async run(ctx, { grupo }) {
    return ctx.steps.gravar(await ctx.steps.carregar(grupo));
  },
});
const reabertura = handler(reabrir, { steps: {}, async run() {} });

async function criarGrupo(organizador: string, status = "aberto"): Promise<string> {
  const g = newId();
  grupos.push(g);
  await admin.transact([
    admin.tx.grupos[g].create({ titulo: `${prefixo}-grupo`, status }).link({ organizador }),
    ...[0, 1, 2].map((i) => admin.tx.participantes[newId()].create({ nome: `p${i}` }).link({ grupo: g })),
  ]);
  return g;
}

async function usuario() {
  const u = await criarUsuarioIC2(prefixo);
  usuarios.push(u.id);
  return u;
}

describe("testCommand on the server", () => {
  test("the organizer's sortear resolves done", async () => {
    const org = await usuario();
    const g = await criarGrupo(org.id);
    const v = await testCommand(schema, [sorteio, reabertura], adminIC2()).as(org).send("sortear", { grupo: g, rodada: 1 });
    expect(v.status).toBe("done");
    expect(v).toMatchObject({ done: true, failed: false, rejected: null, error: null, result: { pares: 3 } });
    const { grupos: gs } = await admin.query({ grupos: { $: { where: { id: g } } } });
    expect(gs[0].status).toBe("sorteado");
  }, 60_000);

  test("fail(code) comes back as the declared error", async () => {
    const org = await usuario();
    const g = await criarGrupo(org.id, "encerrado");
    const v = await testCommand(schema, [sorteio, reabertura], adminIC2()).as(org).send("sortear", { grupo: g, rodada: 1 });
    expect(v).toMatchObject({ status: "failed", error: { code: "GRUPO_ENCERRADO", message: "O grupo está encerrado." } });
  }, 60_000);

  test("a user the rules refuse gets rejected (denied) and nothing runs", async () => {
    const org = await usuario();
    const outro = await usuario();
    const g = await criarGrupo(org.id);
    const v = await testCommand(schema, [sorteio, reabertura], adminIC2()).as(outro).send("sortear", { grupo: g, rodada: 1 });
    expect(v.rejected?.code).toBe("denied");
    expect(v.status).toBeNull();
  }, 60_000);
});
