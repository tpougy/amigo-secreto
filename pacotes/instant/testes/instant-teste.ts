// Utilitários dos testes de integração. Usam SEMPRE o app de teste (amigo-secreto-teste).
// Credenciais vêm do .env da raiz: o Bun o carrega sozinho quando roda da raiz
// (`bun test pacotes/instant/testes/...`); o script `test` deste pacote passa `--env-file=../../.env`.
import { id, init } from "@instantdb/admin";
// `init` do instant-commands/core: o cliente do @instantdb/core mais `commandStore` (o store do `useCommand`).
import { init as initCliente } from "instant-commands/core";
import { LinkArg, type CommandArgs, type CommandDecl } from "instant-commands";
import { uniqueValue } from "instant-commands/schema";
import schema, { reabertura } from "../schema";
import { camposIniciais, gerarCodigo, type Par } from "@amigo/dominio";

function exigir(nome: string): string {
  const v = process.env[nome];
  if (!v) throw new Error(`variável ${nome} ausente (veja .env.example)`);
  return v;
}

export function adminTeste() {
  return init({
    appId: exigir("INSTANT_TEST_APP_ID"),
    adminToken: exigir("INSTANT_TEST_ADMIN_TOKEN"),
    apiURI: exigir("INSTANT_API_URI"),
    schema,
  });
}

/** Espera `cond` ficar verdadeira (o `transact` do core fora do navegador volta "enqueued"). */
export async function esperarAte(cond: () => Promise<boolean>, prazoMs = 5000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < prazoMs) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`condição não ficou verdadeira em ${prazoMs} ms`);
}

export type Admin = ReturnType<typeof adminTeste>;
export type AdminComo = ReturnType<Admin["asUser"]>;
export type Usuario = { email: string; id: string; db: AdminComo };

let _admin: Admin | undefined;
function admin(): Admin {
  return (_admin ??= adminTeste());
}

/** Prefixo único por execução, para isolar os dados de cada rodada de testes. */
export function novoPrefixo(nome: string): string {
  return `t${Date.now().toString(36)}-${nome}`;
}

export async function criarUsuario(prefixo: string): Promise<Usuario> {
  const email = `${prefixo}-${crypto.randomUUID()}@teste.amigo`;
  await admin().auth.createToken({ email });
  const u = await admin().auth.getUser({ email });
  if (!u) throw new Error("usuário de teste não foi criado");
  return { email, id: u.id, db: admin().asUser({ email }) };
}

export type OpcoesGrupo = {
  titulo?: string;
  status?: "aberto" | "sorteado" | "encerrado";
  /** Se o organizador também entra como participante. */
  organizadorParticipa?: boolean;
};

/**
 * Cria o grupo COMO o organizador (não como admin), com 2 campos do tema `livro`.
 * O título leva o prefixo do org (e-mail), para a limpeza achar o grupo.
 * Se `status` != aberto, o admin muda o status depois (simula o worker).
 */
export async function criarGrupoTeste(
  org: Usuario,
  opcoes: OpcoesGrupo = {},
): Promise<{ grupoId: string; codigo: string }> {
  const grupoId = id();
  const codigo = gerarCodigo();
  const [c1, c2] = camposIniciais("livro");
  const passos = [
    org.db.tx.grupos[grupoId]!.create({
      titulo: opcoes.titulo ?? `Grupo de ${org.email}`,
      tema: "livro",
      codigo,
      status: "aberto",
      rodadaAtual: 0,
      criadoEm: Date.now(),
    }).link({ organizador: org.id }),
    ...[c1!, c2!].map((c) =>
      org.db.tx.campos[id()]!.create({
        rotulo: c.rotulo,
        tipo: c.tipo,
        obrigatorio: c.obrigatorio,
        ordem: c.ordem,
        ...(c.opcoes ? { opcoes: c.opcoes } : {}),
      }).link({ grupo: grupoId }),
    ),
  ];
  await org.db.transact(passos);
  if (opcoes.organizadorParticipa) await entrar(org, grupoId, codigo);
  if (opcoes.status && opcoes.status !== "aberto") {
    await admin().transact(admin().tx.grupos[grupoId]!.update({ status: opcoes.status }));
  }
  return { grupoId, codigo };
}

/** O usuário entra no grupo com o código informado. Devolve o id do participante. */
export async function entrar(usuario: Usuario, grupoId: string, codigo: string): Promise<string> {
  const participanteId = id();
  await usuario.db.transact(
    usuario.db.tx.participantes[participanteId]!
      .ruleParams({ codigo })
      .create({
        apelido: usuario.email.split("@")[0]!,
        perfilCompleto: false,
        removido: false,
        entrouEm: Date.now(),
        chave: `${grupoId}:${usuario.id}`,
      })
      .link({ grupo: grupoId, usuario: usuario.id }),
  );
  return participanteId;
}

/**
 * Faz, como admin, o que o worker fará (Task 7) ao concluir um sorteio:
 * apaga os pares anteriores do grupo (`pares.doador`/`receptor` são one-to-one, então cada
 * participante só pode estar em um par por vez), grava os novos, marca o sorteio `done`
 * e o grupo `sorteado` com `rodadaAtual` = rodada do sorteio.
 * `pares` usa ids de participantes.
 */
export async function simularWorker(a: Admin, sorteioId: string, pares: Par[]): Promise<void> {
  const { sorteios } = await a.query({
    sorteios: { $: { where: { id: sorteioId } }, grupo: {} },
  });
  const sorteio = sorteios[0];
  const grupoId = sorteio?.grupo?.id;
  if (!sorteio || !grupoId) throw new Error("sorteio sem grupo");
  const { pares: antigos } = await a.query({
    pares: { $: { where: { "sorteio.grupo.id": grupoId } } },
  });
  if (antigos.length) await a.transact(antigos.map((p) => a.tx.pares[p.id]!.delete()));
  await a.transact([
    ...pares.map((p) =>
      a.tx.pares[id()]!
        .create({ chave: `${sorteioId}:${p.doador}` })
        .link({ sorteio: sorteioId, doador: p.doador, receptor: p.receptor }),
    ),
    a.tx.grupos[grupoId]!.update({ status: "sorteado", rodadaAtual: sorteio.rodada }),
    a.tx.sorteios[sorteioId]!.update({ status: "done", attempts: 1, finishedAt: Date.now() }),
  ]);
}

/**
 * Grava, como o usuário, a linha `pending` do command: o mesmo `create` que o `useCommand` faz
 * (args, `chave` do `unique` calculada, links). `campos` sobrescreve atributos (ex.: uma `chave`
 * errada de propósito). Devolve o id; uma recusa do Instant é lançada (ver `tipoErro`).
 */
export async function enviar<D extends CommandDecl<any>>(
  db: AdminComo,
  decl: D,
  args: CommandArgs<D>,
  campos: Record<string, unknown> = {},
): Promise<string> {
  const valores = args as Record<string, unknown>;
  const dados: Record<string, unknown> = { status: "pending", attempts: 0, createdAt: Date.now() };
  const links: Record<string, string> = {};
  for (const [nome, arg] of Object.entries(decl.spec.args as Record<string, unknown>)) {
    if (arg instanceof LinkArg) links[nome] = valores[nome] as string;
    else if (valores[nome] !== undefined) dados[nome] = valores[nome];
  }
  if (decl.uniqueAttr) dados[decl.uniqueAttr] = uniqueValue(decl, valores);
  const commandId = id();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const passo = (db.tx as any)[decl.entity][commandId].create({ ...dados, ...campos });
  await db.transact(Object.keys(links).length > 0 ? passo.link(links) : passo);
  return commandId;
}

/** O organizador pede a reabertura do grupo (como o botão "Reabrir"). Devolve o id. */
export async function pedirReabertura(org: Usuario, grupoId: string): Promise<string> {
  return enviar(org.db, reabertura, { grupo: grupoId });
}

/**
 * Faz, como admin, o que o handler da reabertura fará: apaga os pares do grupo, grava
 * `status: "aberto"` e `rodadaBase = rodadaAtual`, e marca as reaberturas abertas `done`.
 */
export async function simularReabertura(a: Admin, grupoId: string): Promise<void> {
  const { grupos, pares } = await a.query({
    grupos: { $: { where: { id: grupoId } }, reaberturas: {} },
    pares: { $: { where: { "sorteio.grupo.id": grupoId } } },
  });
  const grupo = grupos[0];
  if (!grupo) throw new Error("grupo não existe");
  if (pares.length) await a.transact(pares.map((p) => a.tx.pares[p.id]!.delete()));
  await a.transact([
    a.tx.grupos[grupoId]!.update({ status: "aberto", rodadaBase: grupo.rodadaAtual }),
    ...grupo.reaberturas
      .filter((r) => r.status === "pending" || r.status === "running")
      .map((r) => a.tx.reaberturas[r.id]!.update({ status: "done", attempts: 1, finishedAt: Date.now() })),
  ]);
}

/**
 * Apaga (via admin) tudo o que os testes do prefixo criaram: os grupos dos organizadores do prefixo
 * (sorteios, reaberturas, participantes etc. vão em cascata), os pedidos de exclusão dos usuários do
 * prefixo (o link com `$users` não tem cascata), os usuários (o `deleteUser` leva os refresh tokens)
 * e, por fim, o histórico do motor que ficou sem dono (`limparOrfaos`).
 */
export async function limparTudo(prefixo: string): Promise<void> {
  const a = admin();
  const { $users } = await a.query({
    $users: { $: { where: { email: { $like: `${prefixo}-%` } } }, gruposOrganizados: {}, pedidosExclusao: {} },
  });
  const grupoIds = $users.flatMap((u) => u.gruposOrganizados.map((g) => g.id));
  await apagarEmLotes("grupos", grupoIds);
  await apagarEmLotes("pedidosExclusao", $users.flatMap((u) => u.pedidosExclusao.map((p) => p.id)));
  for (const u of $users) {
    await a.auth.deleteUser({ id: u.id });
  }
  await limparOrfaos();
}

const LOTE = 100;

/** `delete` em lotes, como admin, dos ids de um namespace do app de teste. */
export async function apagarEmLotes(ns: string, ids: string[]): Promise<void> {
  const a = admin();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const t = (a.tx as any)[ns];
  for (let i = 0; i < ids.length; i += LOTE) {
    await a.transact(ids.slice(i, i + LOTE).map((x) => t[x].delete()));
  }
}

/**
 * Sobras que nenhum teste consegue apagar pelo próprio prefixo, no app de TESTE:
 * - pedidos de exclusão sem usuário (o handler `exclusao-conta` apaga a conta, e o pedido, sem
 *   cascata, perde o link);
 * - `icSteps` cujo dono não existe mais. O motor grava os passos com `owner` = `<entidade>:<id>` (o
 *   command) ou `icRuns:<id>` (o cron), sem link: apagar o command não leva os passos.
 * No app de teste, as duas coisas só podem ser sobra de teste já terminado (as suítes rodam em série).
 */
export async function limparOrfaos(): Promise<{ pedidos: number; passos: number }> {
  const a = admin();
  const { pedidosExclusao } = await a.query({ pedidosExclusao: { usuario: {} } });
  const pedidos = pedidosExclusao.filter((p) => !p.usuario).map((p) => p.id);
  await apagarEmLotes("pedidosExclusao", pedidos);

  const { icSteps } = await a.query({ icSteps: {} });
  const porEntidade = new Map<string, Set<string>>();
  for (const s of icSteps) {
    const [ent, dono] = s.owner.split(":");
    if (!ent || !dono) continue;
    if (!porEntidade.has(ent)) porEntidade.set(ent, new Set());
    porEntidade.get(ent)!.add(dono);
  }
  const vivos = new Set<string>();
  for (const [ent, ids] of porEntidade) {
    const lista = [...ids];
    for (let i = 0; i < lista.length; i += LOTE) {
      const consulta = { [ent]: { $: { where: { id: { $in: lista.slice(i, i + LOTE) } } } } };
      const r = (await a.query(consulta as never)) as Record<string, { id: string }[] | undefined>;
      for (const x of r[ent] ?? []) vivos.add(`${ent}:${x.id}`);
    }
  }
  const passos = icSteps.filter((s) => !vivos.has(s.owner)).map((s) => s.id);
  await apagarEmLotes("icSteps", passos);
  return { pedidos: pedidos.length, passos: passos.length };
}

/** Executa e devolve o erro lançado (ou falha se não lançar). */
export async function erroDe(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("esperava erro, mas a operação deu certo");
}

/** Tipo do erro do Instant (`permission-denied`, `record-not-unique`, `rate-limited`, ...). */
export function tipoErro(e: unknown): string | undefined {
  const b = (e as { body?: { type?: string } })?.body;
  return b?.type;
}

export type Cliente = ReturnType<typeof initCliente<typeof schema>>;

/**
 * Roda `fn` com o SDK cliente (`@instantdb/core`, com o `commandStore` do instant-commands), logado
 * como o usuário: o mesmo caminho do navegador (regras, upload de arquivo, commands). O core só liga fora do navegador se achar um
 * `window`; o storage é em memória e a rede é sempre "online". Tudo é desfeito ao final.
 */
export async function comoCliente<T>(u: Usuario, fn: (db: Cliente) => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const tinhaWindow = "window" in g;
  if (!tinhaWindow) g.window = globalThis;
  class Memoria {
    m = new Map<string, unknown>();
    constructor(_appId: string, _dbName: string) {}
    async getItem(k: string) {
      return this.m.get(k) ?? null;
    }
    async setItem(k: string, v: unknown) {
      this.m.set(k, v);
    }
    async getAllKeys() {
      return [...this.m.keys()];
    }
    async multiSet(kv: [string, unknown][]) {
      for (const [k, v] of kv) this.m.set(k, v);
    }
    async removeItem(k: string) {
      this.m.delete(k);
    }
  }
  const SempreOnline = { getIsOnline: async () => true, listen: () => () => {} };
  const db = initCliente(
    {
      appId: exigir("INSTANT_TEST_APP_ID"),
      apiURI: exigir("INSTANT_API_URI"),
      websocketURI: "wss://instant.tpou.gy/runtime/session",
      schema,
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Memoria as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    SempreOnline as any,
  );
  try {
    const token = await admin().auth.createToken({ email: u.email });
    await db.auth.signInWithToken(token);
    return await fn(db);
  } finally {
    db.shutdown();
    if (!tinhaWindow) delete g.window;
  }
}
