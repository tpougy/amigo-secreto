// Pins, as tests, the server guarantees the v2 durable engine relies on.
// Runs against the dedicated v2 test app only.
import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { id } from "@instantdb/admin";
import { adminIC2, criarUsuarioIC2, novoPrefixo } from "../helpers";

const prefixo = novoPrefixo("garantias");
const admin = adminIC2();
const usuarios: string[] = [];
const grupos: string[] = [];
const notas: string[] = [];

afterAll(async () => {
  await admin.transact(grupos.map((g) => admin.tx.grupos[g]!.delete())).catch(() => {});
  await admin.transact(notas.map((n) => admin.tx.notas[n]!.delete())).catch(() => {});
  await admin.transact(usuarios.map((u) => admin.tx.$users[u]!.delete())).catch(() => {});
}, 30_000);

async function criarGrupo(titulo = `${prefixo}-${id()}`): Promise<string> {
  const g = id();
  grupos.push(g);
  await admin.transact(admin.tx.grupos[g]!.create({ titulo, status: "aberto" }));
  return g;
}

async function titulo(g: string): Promise<string | undefined> {
  const { grupos: r } = await admin.query({ grupos: { $: { where: { id: g } } } });
  return r[0]?.titulo;
}

async function falha(p: Promise<unknown>): Promise<{ type?: string; message: string }> {
  try {
    await p;
  } catch (e: any) {
    return { type: e?.body?.type, message: String(e?.body?.message ?? e?.message) };
  }
  throw new Error("expected the transaction to be rejected");
}

describe("server guarantees", () => {
  test("create of an existing id is rejected, and the rest of the transact is not applied", async () => {
    const g = await criarGrupo();
    const outro = await criarGrupo();
    const err = await falha(
      admin.transact([
        admin.tx.grupos[outro]!.update({ titulo: "alterado" }),
        admin.tx.grupos[g]!.create({ titulo: "dup", status: "aberto" }),
      ]),
    );
    expect(err.type).toBe("validation-failed");
    expect(err.message).toContain("Creating entities that exist");
    expect(await titulo(outro)).not.toBe("alterado");
  });

  test("update upsert:false of a missing id is rejected, and the rest is not applied", async () => {
    const outro = await criarGrupo();
    const ghost = id();
    const err = await falha(
      admin.transact([
        admin.tx.grupos[outro]!.update({ titulo: "alterado" }),
        admin.tx.grupos[ghost]!.update({ titulo: "x" }, { upsert: false }),
      ]),
    );
    expect(err.type).toBe("validation-failed");
    expect(err.message).toContain("Updating entities that don't exist");
    expect(await titulo(outro)).not.toBe("alterado");
    expect(await titulo(ghost)).toBeUndefined();
  });

  test("update upsert:false of a deleted id is rejected and does not recreate it", async () => {
    const g = await criarGrupo();
    await admin.transact(admin.tx.grupos[g]!.delete());
    const err = await falha(admin.transact(admin.tx.grupos[g]!.update({ titulo: "x" }, { upsert: false })));
    expect(err.type).toBe("validation-failed");
    expect(err.message).toContain("Updating entities that don't exist");
    expect(await titulo(g)).toBeUndefined();
  });

  test("duplicate unique value is rejected with record-not-unique, and the rest is not applied", async () => {
    const chave = `${prefixo}-${id()}`;
    const a = id();
    notas.push(a);
    await admin.transact(admin.tx.notas[a]!.create({ chave, valor: { n: 1 }, criadaEm: Date.now() }));
    const outro = await criarGrupo();
    const b = id();
    notas.push(b);
    const err = await falha(
      admin.transact([
        admin.tx.grupos[outro]!.update({ titulo: "alterado" }),
        admin.tx.notas[b]!.create({ chave, valor: { n: 2 }, criadaEm: Date.now() }),
      ]),
    );
    expect(err.type).toBe("record-not-unique");
    expect(await titulo(outro)).not.toBe("alterado");
  });

  test("update upsert:false repeating the current value is accepted", async () => {
    const g = await criarGrupo("igual");
    await admin.transact(admin.tx.grupos[g]!.update({ titulo: "igual" }, { upsert: false }));
    expect(await titulo(g)).toBe("igual");
  });

  test("transact of 500 simple operations finishes in under 5 s", async () => {
    const ids = Array.from({ length: 500 }, () => id());
    grupos.push(...ids);
    const t0 = performance.now();
    await admin.transact(ids.map((g) => admin.tx.grupos[g]!.create({ titulo: `${prefixo}-bulk`, status: "aberto" })));
    expect(performance.now() - t0).toBeLessThan(5000);
  });

  test("request.time rule: past createdAt accepted; far-future one rejected (requestTimeNoCel records whether the server enforces it)", async () => {
    const u = await criarUsuarioIC2(prefixo);
    usuarios.push(u.id);
    const ok = id();
    notas.push(ok);
    await u.db.transact(u.db.tx.notas[ok]!.create({ chave: `${prefixo}-${id()}`, valor: {}, criadaEm: Date.now() }));
    const { notas: lidas } = await admin.query({ notas: { $: { where: { id: ok } } } });
    expect(lidas.length).toBe(1);

    const futuro = id();
    notas.push(futuro);
    let recusado = false;
    let tipo: string | undefined;
    try {
      await u.db.transact(
        u.db.tx.notas[futuro]!.create({
          chave: `${prefixo}-${id()}`,
          valor: {},
          criadaEm: Date.now() + 10 * 60_000,
        }),
      );
    } catch (e: any) {
      recusado = true;
      tipo = e?.body?.type;
    }
    if (recusado) expect(tipo).toBe("permission-denied");
    writeFileSync(
      join(import.meta.dir, "..", "garantias.json"),
      JSON.stringify({ requestTimeNoCel: recusado }, null, 2) + "\n",
    );
    console.log(`requestTimeNoCel=${recusado}`);
  });
});
