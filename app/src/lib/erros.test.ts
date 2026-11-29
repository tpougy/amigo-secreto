import { afterAll, describe, expect, test } from "bun:test";
import { id } from "@instantdb/admin";
import { uniqueValue } from "instant-commands/schema";
import schema from "@amigo/instant";
import {
  adminTeste,
  comoCliente,
  criarGrupoTeste,
  criarUsuario,
  entrar,
  esperarAte,
  limparTudo,
  novoPrefixo,
} from "@amigo/instant/teste";
import { MENSAGEM_TRAVA, ehPermissaoNegada, mensagemDeErro } from "./erros";

// As duas formas de recusa: a do cliente (`InstantError` do @instantdb/core, sem `body`) e a do admin/HTTP.
const doCliente = Object.assign(new Error("Permission denied: not perms-pass?"), { hint: {}, traceId: "t" });
const doAdmin = { body: { type: "permission-denied", message: "Permission denied: not perms-pass?" } };

describe("mensagemDeErro", () => {
  test("com travas, recusa de permissão (cliente ou admin) vira a mensagem de sorteio/reabertura em andamento", () => {
    expect(mensagemDeErro(doCliente, { travas: true })).toBe(MENSAGEM_TRAVA);
    expect(mensagemDeErro(doAdmin, { travas: true })).toBe(MENSAGEM_TRAVA);
    expect(MENSAGEM_TRAVA).toBe("Há um sorteio ou reabertura em andamento. Tente de novo em instantes.");
  });

  test("sem travas, a mensagem continua a do erro", () => {
    expect(mensagemDeErro(doCliente)).toBe("Permission denied: not perms-pass?");
    expect(mensagemDeErro(doAdmin)).toBe("Permission denied: not perms-pass?");
  });

  test("com travas, outros erros não mudam", () => {
    expect(mensagemDeErro({ body: { type: "record-not-unique", message: "Já existe" } }, { travas: true })).toBe("Já existe");
    expect(mensagemDeErro(new Error("Sem conexão"), { travas: true })).toBe("Sem conexão");
    expect(mensagemDeErro(null, { travas: true })).toBe("Algo deu errado. Tente de novo.");
  });

  test("ehPermissaoNegada", () => {
    expect(ehPermissaoNegada(doCliente)).toBe(true);
    expect(ehPermissaoNegada(doAdmin)).toBe(true);
    expect(ehPermissaoNegada(new Error("Validation failed"))).toBe(false);
    expect(ehPermissaoNegada("Permission denied")).toBe(false);
  });
});

const prefixo = novoPrefixo("app-erros");
afterAll(() => limparTudo(prefixo), 60_000);

describe("mensagemDeErro contra o app de teste", () => {
  test("membro tenta sair com um sorteio pendente: a recusa real vira MENSAGEM_TRAVA", async () => {
    const org = await criarUsuario(prefixo);
    const membro = await criarUsuario(prefixo);
    const { grupoId, codigo } = await criarGrupoTeste(org);
    const participanteId = await entrar(membro, grupoId, codigo);
    const admin = adminTeste();
    await admin.transact(
      admin.tx.sorteios[id()]!
        .create({
          status: "pending",
          rodada: 1,
          chave: uniqueValue(schema.commands.sorteio, { grupo: grupoId, rodada: 1 }),
          attempts: 0,
          createdAt: Date.now(),
        })
        .link({ grupo: grupoId }),
    );
    const msg = await comoCliente(membro, async (db) => {
      await esperarAte(async () => (db._reactor as unknown as { status: string }).status === "authenticated", 10_000);
      try {
        await db.transact(db.tx.participantes[participanteId]!.delete());
        return "sem erro";
      } catch (e) {
        return mensagemDeErro(e, { travas: true });
      }
    });
    expect(msg).toBe(MENSAGEM_TRAVA);
  }, 60_000);
});
