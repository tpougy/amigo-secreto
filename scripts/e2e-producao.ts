// E2E contra o app Instant servido por um worker da instant-commands V3: PRODUÇÃO (padrão, o
// `amigo-worker` no Dokku) ou DEV (`--alvo dev`, com um worker local, ex.: `bun run dev`).
// Uso (da raiz, com as credenciais carregadas): bun scripts/e2e-producao.ts [--alvo dev|producao]
// Sai com 0 se tudo passar. Imprime só contagens e status, nunca dados pessoais.
// Tudo o que cria leva o prefixo `e2e-<timestamp>` e é apagado no fim, passe ou falhe.
// Fluxo: 4 pessoas entram e sorteiam; o organizador reabre o grupo, um retardatário entra pelo
// código e a rodada 2 é sorteada com os 5. Depois, uma conta descartável (também `e2e-`) organiza
// um grupo, entra num grupo aberto, responde o perfil e pede "apagar minha conta" (exclusao-conta):
// o worker apaga a conta e os dados dela.
import { id, init } from "@instantdb/admin";
import schema from "@amigo/instant";
import { init as initCore } from "instant-commands/core";
import { camposIniciais, formatarCodigo, gerarCodigo, normalizarCodigo } from "@amigo/dominio";

const argAlvo = process.argv.indexOf("--alvo");
const ALVO = argAlvo >= 0 ? process.argv[argAlvo + 1] : "producao";
if (ALVO !== "dev" && ALVO !== "producao") {
  console.error("uso: bun scripts/e2e-producao.ts [--alvo dev|producao]");
  process.exit(2);
}
const VARS =
  ALVO === "dev"
    ? { app: "INSTANT_DEV_APP_ID", token: "INSTANT_DEV_ADMIN_TOKEN" }
    : { app: "INSTANT_APP_ID", token: "INSTANT_ADMIN_TOKEN" };

// O core do Instant guarda estado em IndexedDB e escuta `window`; no Bun usamos memória e rede sempre ativa.
class ArmazemMemoria {
  private mapa = new Map<string, unknown>();
  constructor(_appId: string, _nome: string) {}
  async getItem(k: string) {
    return this.mapa.get(k);
  }
  async removeItem(k: string) {
    this.mapa.delete(k);
  }
  async multiSet(pares: Array<[string, unknown]>) {
    for (const [k, v] of pares) this.mapa.set(k, v);
  }
  async getAllKeys() {
    return [...this.mapa.keys()];
  }
}
const RedeAtiva = {
  async getIsOnline() {
    return true;
  },
  listen: () => () => {},
};

// O core só liga o cliente se achar `window` (e usa BroadcastChannel entre abas, que aqui vazaria
// de um usuário para o outro no mesmo processo).
(globalThis as Record<string, unknown>).window ??= {};
(globalThis as Record<string, unknown>).BroadcastChannel = undefined;

const PRAZO_MS = 60_000;
const PREFIXO = `e2e-${Date.now()}`;

function exigir(nome: string): string {
  const v = process.env[nome];
  if (!v) throw new Error(`variável ${nome} ausente (veja .env.example)`);
  return v;
}

const admin = init({
  appId: exigir(VARS.app),
  adminToken: exigir(VARS.token),
  apiURI: exigir("INSTANT_API_URI"),
  schema,
});

type Core = ReturnType<typeof initCore<typeof schema>>;
type Usuario = { email: string; id: string; db: ReturnType<typeof admin.asUser>; core: Core };
const cores: Core[] = [];

const t0 = Date.now();
const passo = (msg: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

function confere(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`falhou: ${msg}`);
}

async function criarUsuario(n: number): Promise<Usuario> {
  const email = `${PREFIXO}-${n}@teste.amigo`;
  const token = await admin.auth.createToken({ email });
  const u = await admin.auth.getUser({ email });
  confere(u, `usuário ${n} criado`);
  // Cliente core autenticado como o usuário (o mesmo caminho do navegador, com a instant-commands/core).
  const core: Core = initCore<typeof schema>({
    appId: exigir(VARS.app),
    apiURI: exigir("INSTANT_API_URI"),
    websocketURI: process.env.INSTANT_WS_URI ?? `${exigir("INSTANT_API_URI").replace(/^http/, "ws")}/runtime/session`,
    schema,
    // Um cliente por usuário: sem isto o core devolve o mesmo cliente para o mesmo app.
    __extraDedupeKey: u.id,
  } as any, ArmazemMemoria as never, RedeAtiva as never);
  cores.push(core);
  await core.auth.signInWithToken(token);
  return { email, id: u.id, db: admin.asUser({ email }), core };
}

/** Entra como a UI faz: normaliza o código digitado, acha o grupo pela prévia e cria o participante. */
async function entrarPorCodigo(u: Usuario, digitado: string, apelido: string): Promise<string> {
  const codigo = normalizarCodigo(digitado);
  confere(codigo, "código digitado é válido");
  const r = await u.db.query({ grupos: { $: { where: { codigo } } } }, { ruleParams: { codigo } });
  confere(r.grupos.length === 1, "prévia pelo código mostra exatamente 1 grupo");
  const grupoId = r.grupos[0]!.id;
  const participanteId = id();
  await u.db.transact(
    u.db.tx.participantes[participanteId]!
      .ruleParams({ codigo })
      .create({
        apelido,
        perfilCompleto: false,
        removido: false,
        entrouEm: Date.now(),
        chave: `${grupoId}:${u.id}`,
      })
      .link({ grupo: grupoId, usuario: u.id }),
  );
  return participanteId;
}

/** Envia o command pelo store e espera o worker levá-lo a um estado final; devolve o id e o status. */
async function enviarEEsperar(
  u: Usuario,
  nome: "sorteio" | "reabertura",
  args: { grupo: string; rodada?: number },
): Promise<{ id: string; status: string }> {
  const store = u.core.commandStore(nome);
  const inicio = Date.now();
  let status = "";
  try {
    const final = new Promise<ReturnType<typeof store.current>>((resolve, reject) => {
      const limite = setTimeout(() => resolve(store.current()), PRAZO_MS);
      store.subscribe((v) => {
        if (v.status && v.status !== status) {
          status = v.status;
          passo(`   ${nome}: ${v.status}`);
        }
        if (v.rejected) {
          clearTimeout(limite);
          reject(new Error(`${nome} recusado (${v.rejected.code})`));
        } else if (v.done || v.failed) {
          clearTimeout(limite);
          resolve(v);
        }
      });
    });
    const [, v] = await Promise.all([store.send(args as never), final]);
    passo(`   em ${((Date.now() - inicio) / 1000).toFixed(1)}s`);
    confere(v.id, `${nome} recebeu id`);
    return { id: v.id, status: v.status ?? "" };
  } finally {
    store.destroy();
  }
}

/** Cada usuário vê exatamente 1 par, o dele, e os receptores formam uma permutação. */
async function conferirPares(usuarios: Usuario[], participantes: string[], rodada: number): Promise<void> {
  const receptores = new Set<string>();
  for (const [i, u] of usuarios.entries()) {
    const r = await u.db.query({ pares: { doador: {}, receptor: {}, sorteio: {} } });
    confere(r.pares.length === 1, `usuário ${i} vê exatamente 1 par (viu ${r.pares.length})`);
    const p = r.pares[0]!;
    confere(p.doador?.id === participantes[i], `usuário ${i} é o doador do par que vê`);
    confere(p.receptor && p.receptor.id !== participantes[i], `usuário ${i} não tirou a si mesmo`);
    confere(p.sorteio?.rodada === rodada, `usuário ${i} vê o par da rodada ${rodada}`);
    receptores.add(p.receptor.id);
  }
  confere(receptores.size === usuarios.length, "receptores distintos");
}

/** Donos (`icSteps.owner`) dos passos que o worker gravou para os commands do e2e. */
function donos(sorteios: string[], reaberturas: string[], pedidos: string[]): string[] {
  return [
    ...sorteios.map((x) => `sorteios:${x}`),
    ...reaberturas.map((x) => `reaberturas:${x}`),
    ...pedidos.map((x) => `pedidosExclusao:${x}`),
  ];
}

async function limpar(grupos: string[], pedidos: string[], passosDe: string[]): Promise<void> {
  const { $users } = await admin.query({
    $users: { $: { where: { email: { $like: `${PREFIXO}-%` } } }, gruposOrganizados: {} },
  });
  // Os grupos da conta apagada já não têm organizador ligado: entram pelos ids anotados.
  const grupoIds = [...new Set([...grupos, ...$users.flatMap((u) => u.gruposOrganizados.map((g) => g.id))])];
  if (grupoIds.length) await admin.transact(grupoIds.map((g) => admin.tx.grupos[g]!.delete()));
  // O pedido de exclusão sobrevive ao usuário (sem cascata).
  if (pedidos.length) await admin.transact(pedidos.map((p) => admin.tx.pedidosExclusao[p]!.delete()));
  for (const u of $users) await admin.auth.deleteUser({ id: u.id });
  // Os passos do motor (`icSteps`) não têm link com o command: apagar o command não os leva.
  const { icSteps } = passosDe.length
    ? await admin.query({ icSteps: { $: { where: { owner: { $in: passosDe } } } } })
    : { icSteps: [] };
  if (icSteps.length) await admin.transact(icSteps.map((s) => admin.tx.icSteps[s.id]!.delete()));
  passo(
    `limpeza: ${grupoIds.length} grupo(s), ${pedidos.length} pedido(s), ${$users.length} usuário(s), ${icSteps.length} passo(s) apagados`,
  );
}

/** Confere que não sobrou nada do prefixo nem dos ids criados. */
async function conferirLimpeza(
  grupoIds: string[],
  sorteios: string[],
  reaberturas: string[],
  participantes: string[],
  pedidos: string[],
  passosDe: string[],
) {
  const ou = (ids: string[]) => ({ $in: ids.length ? ids : [id()] });
  const r = await admin.query({
    $users: { $: { where: { email: { $like: `${PREFIXO}-%` } } } },
    grupos: { $: { where: { id: ou(grupoIds) } } },
    pedidosExclusao: { $: { where: { id: ou(pedidos) } } },
    sorteios: { $: { where: { id: ou(sorteios) } } },
    reaberturas: { $: { where: { id: ou(reaberturas) } } },
    participantes: { $: { where: { id: ou(participantes) } } },
    pares: { $: { where: { "sorteio.id": ou(sorteios) } } },
    icSteps: { $: { where: { owner: ou(passosDe) } } },
  });
  const sobras = {
    usuarios: r.$users.length,
    grupos: r.grupos.length,
    sorteios: r.sorteios.length,
    reaberturas: r.reaberturas.length,
    participantes: r.participantes.length,
    pares: r.pares.length,
    pedidos: r.pedidosExclusao.length,
    passos: r.icSteps.length,
  };
  passo(`sobras: ${JSON.stringify(sobras)}`);
  confere(Object.values(sobras).every((n) => n === 0), "nada sobrou depois da limpeza");
}

/** Cria um grupo aberto do `dono` com os campos iniciais do tema "livro"; devolve id e código. */
async function criarGrupo(dono: Usuario, titulo: string): Promise<{ grupoId: string; codigo: string; campos: string[] }> {
  const grupoId = id();
  const codigo = gerarCodigo();
  const campos = camposIniciais("livro").slice(0, 2).map((c) => ({ c, id: id() }));
  await dono.db.transact([
    dono.db.tx.grupos[grupoId]!.create({
      titulo,
      tema: "livro",
      codigo,
      status: "aberto",
      rodadaAtual: 0,
      criadoEm: Date.now(),
    }).link({ organizador: dono.id }),
    ...campos.map(({ c, id: campoId }) =>
      dono.db.tx.campos[campoId]!.create({
        rotulo: c.rotulo,
        tipo: c.tipo,
        obrigatorio: c.obrigatorio,
        ordem: c.ordem,
        ...(c.opcoes ? { opcoes: c.opcoes } : {}),
      }).link({ grupo: grupoId }),
    ),
  ]);
  return { grupoId, codigo, campos: campos.map((c) => c.id) };
}

/**
 * Conta descartável `e2e-`: organiza um grupo (e participa dele), entra num grupo aberto de outra
 * pessoa e responde um campo; pede a exclusão da conta pelo store (como o botão em /conta) e confere
 * que o worker apagou a conta, o grupo dela e a participação/resposta no outro grupo. Só contagens.
 */
async function pernaExclusaoConta(org: Usuario, grupos: string[], pedidos: string[]): Promise<void> {
  const x = await criarUsuario(9);
  const proprio = await criarGrupo(x, `${PREFIXO} grupo da conta`);
  grupos.push(proprio.grupoId);
  const pProprio = await entrarPorCodigo(x, proprio.codigo, "e2e-x");
  const alheio = await criarGrupo(org, `${PREFIXO} grupo aberto`);
  grupos.push(alheio.grupoId);
  const pAlheio = await entrarPorCodigo(x, alheio.codigo, "e2e-x");
  const respostaId = id();
  await x.db.transact(
    x.db.tx.respostas[respostaId]!
      .create({ valor: "e2e", chave: `${pAlheio}:${alheio.campos[0]!}` })
      .link({ participante: pAlheio, campo: alheio.campos[0]! }),
  );
  passo("12. conta descartável: 1 grupo próprio, 1 participação em grupo aberto, 1 resposta");

  // O envio sai pelo store, como na UI; o estado final é lido pelo admin: depois que o `$users`
  // some, a pessoa já não enxerga o próprio pedido (a regra de `view` segue o link com o usuário).
  const store = x.core.commandStore("exclusao-conta");
  let pedidoId: string | null = null;
  try {
    await store.send({ usuario: x.id });
    const v = store.current();
    confere(!v.rejected, `exclusão de conta aceita (${v.rejected?.code ?? ""})`);
    pedidoId = v.id;
  } finally {
    store.destroy();
  }
  confere(pedidoId, "pedido de exclusão recebeu id");
  pedidos.push(pedidoId);
  const inicio = Date.now();
  let status = "";
  while (Date.now() - inicio < PRAZO_MS) {
    const { pedidosExclusao } = await admin.query({ pedidosExclusao: { $: { where: { id: pedidoId } } } });
    const atual = String(pedidosExclusao[0]?.status ?? "");
    if (atual !== status) passo(`   exclusao-conta: ${(status = atual) || "(ainda não visível)"}`);
    if (atual === "done" || atual === "failed" || atual === "cancelled") break;
    await new Promise((r) => setTimeout(r, 300));
  }
  passo(`   em ${((Date.now() - inicio) / 1000).toFixed(1)}s`);
  confere(status === "done", `exclusão de conta concluída em até ${PRAZO_MS / 1000}s (status: ${status})`);
  const e = { id: pedidoId };
  const r = await admin.query({
    $users: { $: { where: { id: x.id } } },
    grupos: { $: { where: { id: proprio.grupoId } } },
    participantes: { $: { where: { id: { $in: [pProprio, pAlheio] } } } },
    respostas: { $: { where: { id: respostaId } } },
    pedidosExclusao: { $: { where: { id: e.id } } },
  });
  const restos = {
    usuario: r.$users.length,
    grupoProprio: r.grupos.length,
    participacoes: r.participantes.length,
    respostas: r.respostas.length,
  };
  passo(`13. exclusão done; resultado ${JSON.stringify(r.pedidosExclusao[0]?.result ?? null)}; restos ${JSON.stringify(restos)}`);
  confere(Object.values(restos).every((n) => n === 0), "conta e dados dela apagados");
}

async function main(): Promise<void> {
  let grupoId: string | undefined;
  const gruposCriados: string[] = [];
  const pedidos: string[] = [];
  const sorteios: string[] = [];
  const reaberturas: string[] = [];
  const participantes: string[] = [];
  let falha: unknown;
  try {
    passo(`alvo ${ALVO}, prefixo ${PREFIXO}`);
    // 1. organizador e 3 participantes. `allSettled`: se um falhar, espera os outros terminarem antes
    // da limpeza (senão um usuário criado depois dela sobraria).
    const criados = await Promise.allSettled([0, 1, 2, 3].map(criarUsuario));
    const recusa = criados.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (recusa) throw recusa.reason;
    const [org, ...outros] = criados.map((r) => (r as PromiseFulfilledResult<Usuario>).value);
    const retardatario = await criarUsuario(4);
    const usuarios = [org!, ...outros];
    passo(`1. ${usuarios.length} usuários criados (organizador + 3)`);

    // o organizador cria o grupo
    grupoId = id();
    const codigo = gerarCodigo();
    const [c1, c2] = camposIniciais("livro");
    await org!.db.transact([
      org!.db.tx.grupos[grupoId]!.create({
        titulo: `${PREFIXO} grupo`,
        tema: "livro",
        codigo,
        status: "aberto",
        rodadaAtual: 0,
        criadoEm: Date.now(),
      }).link({ organizador: org!.id }),
      ...[c1!, c2!].map((c) =>
        org!.db.tx.campos[id()]!.create({
          rotulo: c.rotulo,
          tipo: c.tipo,
          obrigatorio: c.obrigatorio,
          ordem: c.ordem,
          ...(c.opcoes ? { opcoes: c.opcoes } : {}),
        }).link({ grupo: grupoId }),
      ),
    ]);

    // 2. todos entram pelo código (digitado com ruído, como na UI)
    const digitado = formatarCodigo(codigo).toLowerCase();
    for (const [i, u] of usuarios.entries()) {
      participantes.push(await entrarPorCodigo(u, ` ${digitado} `, `e2e-${i}`));
    }
    passo(`2. ${participantes.length} participantes entraram pelo código`);

    // 3 e 4. o organizador pede o sorteio e espera `done` (o worker da V3 é quem processa)
    const s1 = await enviarEEsperar(org!, "sorteio", { grupo: grupoId, rodada: 1 });
    sorteios.push(s1.id);
    confere(s1.status === "done", `sorteio concluído em até ${PRAZO_MS / 1000}s (status: ${s1.status})`);
    passo("3-4. rodada 1 concluída");

    // 5. cada um vê exatamente 1 par, o dele, e os receptores formam uma permutação
    await conferirPares(usuarios, participantes, 1);
    passo("5. cada participante vê exatamente 1 par");

    // 6. o organizador reabre o grupo (como o botão "Reabrir grupo para novos participantes")
    // 7. o worker desfaz o sorteio: grupo aberto, rodadaBase = 1 e ninguém vê par
    const r1 = await enviarEEsperar(org!, "reabertura", { grupo: grupoId });
    reaberturas.push(r1.id);
    confere(r1.status === "done", `reabertura concluída em até ${PRAZO_MS / 1000}s (status: ${r1.status})`);
    const { grupos } = await admin.query({ grupos: { $: { where: { id: grupoId } } } });
    confere(grupos[0]?.status === "aberto", "grupo voltou a aberto");
    confere(grupos[0]?.rodadaAtual === 1 && grupos[0]?.rodadaBase === 1, "rodadaAtual 1 e rodadaBase 1");
    for (const [i, u] of usuarios.entries()) {
      const r = await u.db.query({ pares: {} });
      confere(r.pares.length === 0, `usuário ${i} não vê par depois de reabrir (viu ${r.pares.length})`);
    }
    passo("7. grupo reaberto e pares apagados");

    // 8. o retardatário entra pelo código
    usuarios.push(retardatario);
    participantes.push(await entrarPorCodigo(retardatario, digitado, "e2e-4"));
    passo("8. retardatário entrou pelo código");

    // 9. sorteia a rodada 2 com os 5
    const s2 = await enviarEEsperar(org!, "sorteio", { grupo: grupoId, rodada: 2 });
    sorteios.push(s2.id);
    confere(s2.status === "done", `rodada 2 concluída em até ${PRAZO_MS / 1000}s (status: ${s2.status})`);
    passo("9. rodada 2 concluída");

    // 10. cada um dos 5 vê exatamente 1 par, o da rodada 2
    await conferirPares(usuarios, participantes, 2);
    passo("10. cada um dos 5 vê exatamente 1 par");

    // 12 e 13. conta descartável pede "apagar minha conta"
    await pernaExclusaoConta(org!, gruposCriados, pedidos);
  } catch (e) {
    falha = e;
  }

  // 11. apaga tudo, passe ou falhe
  try {
    if (grupoId) gruposCriados.push(grupoId);
    const passosDe = donos(sorteios, reaberturas, pedidos);
    await limpar(gruposCriados, pedidos, passosDe);
    await conferirLimpeza(gruposCriados, sorteios, reaberturas, participantes, pedidos, passosDe);
    passo("11. limpeza conferida");
  } catch (e) {
    falha ??= e;
  }

  for (const c of cores) c.shutdown();
  if (falha) {
    console.error(`E2E FALHOU: ${falha instanceof Error ? falha.message : String(falha)}`);
    process.exit(1);
  }
  passo("E2E OK");
  process.exit(0);
}

await main();
