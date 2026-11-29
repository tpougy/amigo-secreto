// Schema do Instant (apps `amigo-secreto`, `amigo-secreto-teste` e `amigo-secreto-dev`).
// Aplicado com `infra/instant/instant-push.sh <prod|teste>`; no app dev, pelo `bun run dev`.
//
// Os três commands (`sorteio`, `reabertura`, `exclusao-conta`) são declarados aqui, dentro do
// `schema()` de `instant-commands`: dele saem as entidades `sorteios`, `reaberturas` e
// `pedidosExclusao` (com os atributos padrão do motor), os links `sorteioGrupo`, `reaberturaGrupo`
// e `pedidoExclusaoUsuario` e as entidades do motor (`icSteps`, `icRuns`, `icSchedules`,
// `icWorker`). As regras saem de `perms()` (perms.ts). Os nomes de entidades, links e o atributo
// `chave` são os de produção: mudá-los faria o push apagar dados.
import { i } from "@instantdb/core";
import { z } from "zod";
import { command, schema as defineSchema, semCommandAberto } from "instant-commands/schema";
import type { ValorResposta } from "@amigo/dominio";

// Recusas do envio (antes de existir o pedido) comuns aos três commands; o front mostra a mensagem.
const RECUSAS = {
  offline: "Sem conexão. Tente de novo quando voltar a internet.",
  denied: "Você não tem permissão para fazer isso agora.",
  invalid: "Pedido inválido. Recarregue a página e tente de novo.",
};

// `EXPIRED` (passou o `deadline`): o motor grava e o front mostra esta mensagem.
const EXPIROU =
  "O pedido expirou antes de ser processado. Confira se o relógio do seu aparelho está certo e tente de novo.";

// Pedidos de sorteio e de reabertura: 5 por hora por usuário (cobra também os negados).
const CINCO_POR_HORA = {
  limits: [{ capacity: 5, refill: { amount: 5, period: "1 hour", type: "greedy" as const } }],
};

export const sorteio = command({
  entity: "sorteios",
  args: {
    grupo: command.link("grupos", { reverse: "sorteios", onDelete: "cascade", name: "sorteioGrupo" }),
    rodada: i.number(),
  },
  // Um pedido por grupo e rodada: `chave` = <grupoId>:<rodada>, conferida pela regra gerada. Um
  // sorteio que falha libera a chave.
  unique: { args: ["grupo", "rodada"], attr: "chave" },
  // Enquanto o sorteio está aberto, as regras do app recusam mudanças nos participantes, nas
  // restrições e no status do grupo (`semCommandAberto` em perms.ts).
  locks: "grupo",
  bind: {
    ehOrganizador: "auth.id != null && auth.id in data.ref('grupo.organizador.id')",
    ehMembro: "auth.id != null && auth.id in data.ref('grupo.participantes.usuario.id')",
    // Rodada seguinte à atual, no máximo 3 por abertura (rodada − rodadaBase ≤ 3, com
    // rodadaBase ausente = 0: grupos antigos não têm o atributo e o ref volta vazio ou [null]).
    // Como rodadaBase ≥ 0, `rodada <= 3` já basta quando cabe.
    rodadaValida:
      "(data.rodada <= 3 || data.ref('grupo.rodadaBase').exists(b, b != null && data.rodada - b <= 3)) && (data.rodada - 1) in data.ref('grupo.rodadaAtual')",
    grupoNaoEncerrado: "!('encerrado' in data.ref('grupo.status'))",
    // Com uma reabertura aberta, o sorteio espera: senão a reabertura apagaria os pares novos.
    // O mesmo texto de `semCommandAberto(reabertura, "grupo")` (a reabertura é declarada depois).
    semReaberturaAberta:
      "!('pending' in data.ref('grupo.reaberturas.status') || 'running' in data.ref('grupo.reaberturas.status'))",
  },
  allow: {
    // A biblioteca acrescenta o rateLimit (primeiro: todo pedido, inclusive negado, gasta um
    // token), a conferência da `chave` e os campos padrão (`status == 'pending'` etc.).
    create: "ehOrganizador && rodadaValida && grupoNaoEncerrado && semReaberturaAberta",
    view: "ehMembro || ehOrganizador",
    // O servidor checa `delete` também nos filhos apagados em cascata: sem isso o organizador
    // não consegue apagar o grupo depois do sorteio. Não lhe dá poder novo (ele já pode apagar o
    // grupo inteiro) nem revela pares.
    delete: "ehOrganizador",
    // Os pares (link `parSorteio`) ficam protegidos pelo lado `pares` (perms.ts) e pelo
    // `update: "false"` gerado; testado em permissoes.commands.test.ts.
    link: { grupo: "auth.id in linkedData.ref('organizador.id')" },
  },
  rateLimit: CINCO_POR_HORA,
  result: z.object({ pares: z.number().int() }),
  errors: {
    RODADA_INVALIDA: "Rodada inválida",
    PARTICIPANTES_MUDARAM: "Os participantes mudaram durante o sorteio. Tente de novo.",
    GRUPO_ENCERRADO: "O grupo foi encerrado.",
    GRUPO_INEXISTENTE: "O grupo não existe mais",
    // Os dois `ErroSorteio` de @amigo/dominio (`sortear`), com as mesmas mensagens.
    POUCOS_PARTICIPANTES: "São necessários pelo menos 3 participantes",
    RESTRICOES_IMPOSSIVEIS: "As restrições tornam o sorteio impossível",
  },
  rejected: {
    ...RECUSAS,
    duplicate: "Já existe um pedido de sorteio para esta rodada.",
    rateLimited: "Muitos pedidos de sorteio em pouco tempo. Tente de novo mais tarde.",
  },
  defaultErrorMessage: "Não foi possível concluir o sorteio. Tente de novo.",
  expiredMessage: EXPIROU,
  deadline: "10m",
});

// Reabrir o grupo (desfazer o sorteio): só o organizador cria, com o grupo `sorteado` e sem
// sorteio aberto; o worker apaga os pares, reabre o grupo e grava `rodadaBase`.
export const reabertura = command({
  entity: "reaberturas",
  args: {
    grupo: command.link("grupos", { reverse: "reaberturas", onDelete: "cascade", name: "reaberturaGrupo" }),
  },
  locks: "grupo",
  bind: {
    ehOrganizador: "auth.id != null && auth.id in data.ref('grupo.organizador.id')",
    ehMembro: "auth.id != null && auth.id in data.ref('grupo.participantes.usuario.id')",
    grupoSorteado: "'sorteado' in data.ref('grupo.status')",
    semSorteioAberto: semCommandAberto(sorteio, "grupo"),
  },
  allow: {
    create: "ehOrganizador && grupoSorteado && semSorteioAberto",
    view: "ehMembro || ehOrganizador",
    // Como em sorteio: o servidor checa `delete` também nos filhos apagados em cascata (avaliado
    // no estado anterior, com o grupo ainda ligado), então sem isso o organizador não apaga o
    // grupo depois de reabrir. Não lhe dá poder novo: ele já pode apagar o grupo inteiro.
    delete: "ehOrganizador",
    link: { grupo: "auth.id in linkedData.ref('organizador.id')" },
  },
  rateLimit: CINCO_POR_HORA,
  result: z.object({ pares: z.number().int() }),
  errors: {
    GRUPO_INEXISTENTE: "O grupo não existe mais",
    GRUPO_NAO_SORTEADO: "O grupo não está sorteado",
    SORTEIO_EM_ANDAMENTO: "Há um sorteio em andamento",
  },
  rejected: {
    ...RECUSAS,
    rateLimited: "Muitos pedidos de reabertura em pouco tempo. Tente de novo mais tarde.",
  },
  defaultErrorMessage: "Não foi possível reabrir o grupo. Tente de novo.",
  expiredMessage: EXPIROU,
  deadline: "10m",
});

// "Apagar minha conta": o próprio usuário cria (ligado ao próprio $users) e vê; o worker executa.
// Sem cascata: o pedido sobrevive ao usuário, como histórico. Sem `deadline` (retries longos) e
// sem limite de idade na fila: um pedido antigo ainda deve ser cumprido.
export const exclusaoConta = command({
  entity: "pedidosExclusao",
  args: {
    usuario: command.link("$users", { reverse: "pedidosExclusao", name: "pedidoExclusaoUsuario" }),
  },
  allow: {
    create: "auth.id != null && auth.id in data.ref('usuario.id')",
    view: "auth.id != null && auth.id in data.ref('usuario.id')",
    delete: "false",
    link: { usuario: "auth.id == linkedData.id" },
  },
  result: z.object({
    anonimizadas: z.number().int(),
    semRefazer: z.number().int(),
    apagadas: z.number().int(),
    grupos: z.number().int(),
  }),
  rejected: RECUSAS,
  defaultErrorMessage: "Não foi possível apagar a conta.",
  maxQueueAge: null,
});

const _schema = defineSchema({
  entities: {
    $files: i.entity({
      path: i.string().unique().indexed(),
      url: i.string(),
    }),
    $users: i.entity({
      email: i.string().unique().indexed().optional(),
    }),
    grupos: i.entity({
      titulo: i.string(),
      descricao: i.string().optional(),
      tema: i.string().indexed(),
      codigo: i.string().unique().indexed(),
      dataSorteioPrevista: i.date().optional(),
      dataEvento: i.date().optional(),
      valorSugerido: i.number().optional(),
      status: i.string().indexed(), // aberto | sorteado | encerrado
      rodadaAtual: i.number(), // começa em 0
      // rodadaAtual no momento da última reabertura (ausente = 0): o limite de 3 sorteios vale
      // por abertura (rodada − rodadaBase ≤ 3). Só o worker (admin) grava.
      rodadaBase: i.number().optional(),
      criadoEm: i.date(),
      // Apelido do organizador, gravado na criação: a prévia e a página mostram "Organizado por".
      organizadorApelido: i.string().optional(),
      // Ligado pelo organizador: membros veem as respostas uns dos outros (ausente = desligado).
      perfisVisiveis: i.boolean().optional(),
    }),
    campos: i.entity({
      rotulo: i.string(),
      ajuda: i.string().optional(),
      tipo: i.string(),
      opcoes: i.json<string[]>().optional(),
      obrigatorio: i.boolean(),
      ordem: i.number(),
    }),
    participantes: i.entity({
      apelido: i.string(),
      perfilCompleto: i.boolean(),
      removido: i.boolean(),
      viuParNaRodada: i.number().optional(),
      // Rodada em que o participante foi removido (só se removido depois de um sorteio).
      removidoNaRodada: i.number().optional(),
      entrouEm: i.date(),
      chave: i.string().unique(), // <grupoId>:<userId>
    }),
    respostas: i.entity({
      valor: i.json<ValorResposta>(),
      chave: i.string().unique(), // <participanteId>:<campoId>
    }),
    // Registro único (id ESTATISTICAS_ID): contador público da landing, gravado só pelo worker.
    estatisticas: i.entity({
      gruposOrganizados: i.number(),
      contadoAte: i.date(), // criação do grupo mais recente já contado
      atualizadoEm: i.date(),
    }),
    restricoes: i.entity({
      motivo: i.string().optional(),
    }),
    pares: i.entity({
      chave: i.string().unique(), // <sorteioId>:<doadorParticipanteId>
    }),
    // Os pedidos `sorteios`, `reaberturas` e `pedidosExclusao` saem de `commands` (abaixo).
  },
  links: {
    grupoOrganizador: {
      forward: { on: "grupos", has: "one", label: "organizador" },
      reverse: { on: "$users", has: "many", label: "gruposOrganizados" },
    },
    campoGrupo: {
      forward: { on: "campos", has: "one", label: "grupo", onDelete: "cascade" },
      reverse: { on: "grupos", has: "many", label: "campos" },
    },
    participanteGrupo: {
      forward: { on: "participantes", has: "one", label: "grupo", onDelete: "cascade" },
      reverse: { on: "grupos", has: "many", label: "participantes" },
    },
    participanteUsuario: {
      forward: { on: "participantes", has: "one", label: "usuario" },
      reverse: { on: "$users", has: "many", label: "participacoes" },
    },
    respostaParticipante: {
      forward: { on: "respostas", has: "one", label: "participante", onDelete: "cascade" },
      reverse: { on: "participantes", has: "many", label: "respostas" },
    },
    respostaCampo: {
      forward: { on: "respostas", has: "one", label: "campo", onDelete: "cascade" },
      reverse: { on: "campos", has: "many", label: "respostas" },
    },
    restricaoGrupo: {
      forward: { on: "restricoes", has: "one", label: "grupo", onDelete: "cascade" },
      reverse: { on: "grupos", has: "many", label: "restricoes" },
    },
    // Sem cascata nos participantes: quem sai do grupo não precisa (nem pode) apagar restrições;
    // a restrição fica órfã, o sorteio a ignora e o organizador a vê como "Ignorada".
    restricaoParticipanteA: {
      forward: { on: "restricoes", has: "one", label: "participanteA" },
      reverse: { on: "participantes", has: "many", label: "restricoesA" },
    },
    restricaoParticipanteB: {
      forward: { on: "restricoes", has: "one", label: "participanteB" },
      reverse: { on: "participantes", has: "many", label: "restricoesB" },
    },
    parSorteio: {
      forward: { on: "pares", has: "one", label: "sorteio", onDelete: "cascade" },
      reverse: { on: "sorteios", has: "many", label: "pares" },
    },
    parDoador: {
      forward: { on: "pares", has: "one", label: "doador", onDelete: "cascade" },
      reverse: { on: "participantes", has: "one", label: "doando" },
    },
    parReceptor: {
      forward: { on: "pares", has: "one", label: "receptor", onDelete: "cascade" },
      reverse: { on: "participantes", has: "one", label: "recebidoDe" },
    },
    grupoCapa: {
      forward: { on: "grupos", has: "one", label: "capa" },
      reverse: { on: "$files", has: "one", label: "grupoCapa" },
    },
    // `sorteioGrupo`, `reaberturaGrupo` e `pedidoExclusaoUsuario` saem de `commands`.
  },
  rooms: {},
  commands: { sorteio, reabertura, "exclusao-conta": exclusaoConta },
});

type _AppSchema = typeof _schema;
interface AppSchema extends _AppSchema {}
const schema: AppSchema = _schema;

export type { AppSchema };
export default schema;
