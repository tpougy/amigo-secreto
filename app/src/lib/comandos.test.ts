// O store de commands do front (`commandStore`, a mesma lógica do `useCommand`) contra o app de teste
// (amigo-secreto-teste), com o schema do app: o que o painel do sorteio vê.
import { afterAll, describe, expect, test } from "bun:test";
import { id } from "@instantdb/admin";
import { uniqueValue } from "instant-commands/schema";
import type { CommandView } from "instant-commands/core";
import schema from "@amigo/instant";
import {
  adminTeste,
  comoCliente,
  criarGrupoTeste,
  criarUsuario,
  esperarAte,
  limparTudo,
  novoPrefixo,
  type Cliente,
} from "@amigo/instant/teste";

const prefixo = novoPrefixo("app-comandos");
afterAll(() => limparTudo(prefixo), 60_000);

type VistaSorteio = CommandView<typeof schema.commands.sorteio>;

/** O store recusa com `offline` antes de a conexão estar `authenticated`. */
async function conectado(db: Cliente): Promise<void> {
  await esperarAte(async () => (db._reactor as unknown as { status: string }).status === "authenticated", 10_000);
}

describe("commandStore do sorteio no app de teste", () => {
  test("Foco 1: dois envios seguidos da mesma rodada criam um command só; o segundo é duplicate", async () => {
    const org = await criarUsuario(prefixo);
    const { grupoId } = await criarGrupoTeste(org);
    await comoCliente(org, async (db) => {
      await conectado(db);
      const store = db.commandStore("sorteio");
      try {
        await store.send({ grupo: grupoId, rodada: 1 });
        expect(store.current().rejected).toBeNull();
        expect(store.current().id).toBeString();
        await store.send({ grupo: grupoId, rodada: 1 });
        expect(store.current().rejected).toEqual({
          code: "duplicate",
          message: "Já existe um pedido de sorteio para esta rodada.",
        });
        expect(store.current().sending).toBe(false);
        const { sorteios } = await adminTeste().query({ sorteios: { $: { where: { "grupo.id": grupoId } } } });
        expect(sorteios).toHaveLength(1);
      } finally {
        store.destroy();
      }
    });
  }, 60_000);

  test("Foco 5: store novo com latest vê running/sorteando na primeira entrega e depois done, sem failed no meio", async () => {
    const org = await criarUsuario(prefixo);
    const { grupoId } = await criarGrupoTeste(org);
    const admin = adminTeste();
    const sorteioId = id();
    // O que o worker deixa gravado no meio do sorteio (a página foi recarregada nesse ponto).
    await admin.transact(
      admin.tx.sorteios[sorteioId]!
        .create({
          status: "running",
          phase: "sorteando",
          rodada: 1,
          chave: uniqueValue(schema.commands.sorteio, { grupo: grupoId, rodada: 1 }),
          attempts: 1,
          createdAt: Date.now(),
        })
        .link({ grupo: grupoId }),
    );
    await comoCliente(org, async (db) => {
      const store = db.commandStore("sorteio", { latest: { grupo: grupoId } });
      const vistas: VistaSorteio[] = [];
      store.subscribe((v) => vistas.push(v));
      try {
        await esperarAte(async () => vistas.some((v) => v.status !== null), 10_000);
        const primeira = vistas.find((v) => v.status !== null)!;
        expect(primeira).toMatchObject({ id: sorteioId, status: "running", phase: "sorteando", open: true, canSend: false });

        await admin.transact(
          admin.tx.sorteios[sorteioId]!.update({ status: "done", phase: null, result: { pares: 3 }, finishedAt: Date.now() }),
        );
        await esperarAte(async () => store.current().status === "done", 10_000);
        expect(store.current()).toMatchObject({ id: sorteioId, done: true, result: { pares: 3 }, error: null });
        expect(vistas.filter((v) => v.status !== null).map((v) => v.status)).not.toContain("failed");
        expect(vistas.some((v) => v.error !== null)).toBe(false);
      } finally {
        store.destroy();
      }
    });
  }, 60_000);
  test("EXPIRED: sorteio e reabertura expirados mostram a mensagem em português (também com a linha gravada no padrão em inglês)", async () => {
    const org = await criarUsuario(prefixo);
    const { grupoId } = await criarGrupoTeste(org);
    const admin = adminTeste();
    const sorteioId = id();
    const reaberturaId = id();
    const ingles = "The request expired before it could run. Check your device clock and try again.";
    const falha = { status: "failed", errorCode: "EXPIRED", error: ingles, attempts: 1, createdAt: Date.now(), finishedAt: Date.now() };
    await admin.transact([
      admin.tx.sorteios[sorteioId]!
        .create({ ...falha, rodada: 1, chave: `${grupoId}:1:erro:${sorteioId}` })
        .link({ grupo: grupoId }),
      admin.tx.reaberturas[reaberturaId]!.create(falha).link({ grupo: grupoId }),
    ]);
    const esperado = {
      code: "EXPIRED",
      message: "O pedido expirou antes de ser processado. Confira se o relógio do seu aparelho está certo e tente de novo.",
    };
    await comoCliente(org, async (db) => {
      const sorteio = db.commandStore("sorteio", { latest: { grupo: grupoId } });
      const reabertura = db.commandStore("reabertura", { latest: { grupo: grupoId } });
      try {
        await esperarAte(async () => sorteio.current().status === "failed" && reabertura.current().status === "failed", 10_000);
        expect(sorteio.current()).toMatchObject({ id: sorteioId, failed: true, error: esperado });
        expect(reabertura.current()).toMatchObject({ id: reaberturaId, failed: true, error: esperado });
      } finally {
        sorteio.destroy();
        reabertura.destroy();
      }
    });
  }, 60_000);
});
