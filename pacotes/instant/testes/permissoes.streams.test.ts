// `$streams` (Instant Streams): o app não usa mais streams (a fase do sorteio saiu com a V1), e a
// regra em perms.ts nega tudo ao cliente. Roda contra o app de TESTE (amigo-secreto-teste).
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { init } from "@instantdb/admin";
import { adminTeste, comoCliente, criarUsuario, limparTudo, novoPrefixo, type Usuario } from "./instant-teste";

setDefaultTimeout(30_000);

const PREFIXO = novoPrefixo("perm-streams");

/** `$streams` é entidade de sistema fora do schema do app: o admin com schema recusa consultá-la. */
const semSchema = init({
  appId: process.env.INSTANT_TEST_APP_ID!,
  adminToken: process.env.INSTANT_TEST_ADMIN_TOKEN!,
  apiURI: process.env.INSTANT_API_URI!,
});

const criados: string[] = [];

async function streamsDe(clientId: string): Promise<{ id: string }[]> {
  const { $streams } = await semSchema.query({ $streams: { $: { where: { clientId } } } });
  return $streams as { id: string }[];
}

/** Promessa com prazo: o que não termina em `ms` vira "prazo". */
function comPrazo<T>(p: Promise<T>, ms: number): Promise<T | "prazo"> {
  return Promise.race([p, new Promise<"prazo">((r) => setTimeout(() => r("prazo"), ms))]);
}

let U: Usuario;

beforeAll(async () => {
  U = await criarUsuario(PREFIXO);
});

afterAll(async () => {
  for (const clientId of criados) {
    const s = await streamsDe(clientId);
    if (s.length) await semSchema.transact(s.map((x) => semSchema.tx.$streams[x.id]!.delete()));
  }
  await limparTudo(PREFIXO);
}, 60_000);

describe("$streams", () => {
  test("cliente logado não cria nem escreve um stream", async () => {
    const clientId = `${PREFIXO}-escrita`;
    criados.push(clientId);
    await comoCliente(U, async (db) => {
      try {
        const w = db.streams.createWriteStream({ clientId }).getWriter();
        await comPrazo(
          (async () => {
            await w.write("conteudo-do-cliente\n");
            await w.close();
          })(),
          5000,
        );
      } catch {
        // Recusa na escrita: esperado.
      }
      // Dá tempo de o servidor gravar, se fosse aceitar.
      await new Promise((r) => setTimeout(r, 1500));
    });
    expect(await streamsDe(clientId)).toEqual([]);
  });

  test("cliente logado não lê um stream escrito pelo admin", async () => {
    const clientId = `${PREFIXO}-leitura`;
    criados.push(clientId);
    const admin = adminTeste();
    const w = admin.streams.createWriteStream({ clientId }).getWriter();
    await w.write("conteudo-do-admin\n");
    await w.close();
    expect(await streamsDe(clientId)).toHaveLength(1);

    const lido = await comoCliente(U, async (db) => {
      const leitor = db.streams.createReadStream({ clientId }).getReader();
      let texto = "";
      const prazo = setTimeout(() => void leitor.cancel().catch(() => {}), 5000);
      try {
        for (;;) {
          const { value, done } = await leitor.read();
          if (done) break;
          texto += value;
        }
      } catch {
        texto += "<erro>";
      } finally {
        clearTimeout(prazo);
      }
      return texto;
    });
    expect(lido).not.toContain("conteudo-do-admin");
  });
});
