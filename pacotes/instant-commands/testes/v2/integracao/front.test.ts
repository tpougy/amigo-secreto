// The front command store (`@instantdb/core`) against the real server (v2 test app).
import { afterAll, describe, expect, test } from "bun:test";
import { id as newId } from "@instantdb/admin";
import { createCommandStore, type CommandView } from "../../../src/front/store";
import { sortear } from "../app/schema";
import { adminIC2, clienteCoreIC2, criarUsuarioIC2, esperarAte, novoPrefixo } from "../helpers";

const prefixo = novoPrefixo("front");
const admin = adminIC2() as any;
const grupos: string[] = [];

afterAll(async () => {
  // Cascade removes the sorteios linked to the groups.
  if (grupos.length) await admin.transact(grupos.map((g) => admin.tx.grupos[g].delete()));
}, 30_000);

describe("commandStore on the server", () => {
  test("send goes through pending, latest sees the same id, and the same round again is duplicate", async () => {
    const org = await criarUsuarioIC2(prefixo);
    const g = newId();
    grupos.push(g);
    await admin.transact(admin.tx.grupos[g].create({ titulo: `${prefixo}-grupo`, status: "aberto" }).link({ organizador: org.id }));

    await clienteCoreIC2(org, async (core) => {
      const a = createCommandStore({ core, decl: sortear });
      const b = createCommandStore({ core, decl: sortear, latest: { grupo: g } });
      const va: CommandView<typeof sortear>[] = [];
      let vb: CommandView<typeof sortear> | null = null;
      a.subscribe((v) => va.push(v));
      b.subscribe((v) => (vb = v));
      try {
        await a.send({ grupo: g, rodada: 1 });
        const last = () => va[va.length - 1]!;
        expect(last().rejected).toBeNull();
        expect(va.some((v) => v.sending)).toBe(true);
        await esperarAte(() => last().status === "pending");
        const sent = last().id;
        expect(sent).toBeString();
        expect(last()).toMatchObject({ open: true, canSend: false, sending: false });
        await esperarAte(() => vb?.id === sent);
        expect(vb!.status).toBe("pending");

        await a.send({ grupo: g, rodada: 1 });
        expect(last().rejected).toEqual({ code: "duplicate", message: "Já existe um pedido de sorteio para esta rodada." });
        expect(last().sending).toBe(false);
        const { sorteios } = await admin.query({ sorteios: { $: { where: { "grupo.id": g } } } });
        expect(sorteios).toHaveLength(1);
      } finally {
        a.destroy();
        b.destroy();
      }
    });
  }, 60_000);

  test("a user who is not the organizer is refused as denied", async () => {
    const org = await criarUsuarioIC2(prefixo);
    const outro = await criarUsuarioIC2(prefixo);
    const g = newId();
    grupos.push(g);
    await admin.transact(admin.tx.grupos[g].create({ titulo: `${prefixo}-grupo`, status: "aberto" }).link({ organizador: org.id }));
    await clienteCoreIC2(outro, async (core) => {
      const a = createCommandStore({ core, decl: sortear });
      let v: CommandView<typeof sortear> | null = null;
      a.subscribe((x) => (v = x));
      try {
        await a.send({ grupo: g, rodada: 1 });
        expect(v!.rejected).toEqual({ code: "denied", message: "You are not allowed to do this." });
        expect(v!.id).toBeNull();
      } finally {
        a.destroy();
      }
    });
  }, 60_000);
});
