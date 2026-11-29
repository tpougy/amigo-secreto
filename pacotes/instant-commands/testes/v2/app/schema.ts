// Schema of the v2 test app (`instant-commands-teste-v2`), declared with `schema()`/`command()`.
// Applied with testes/v2/push-app-teste.sh.
import { i } from "@instantdb/core";
import { command, schema, semCommandAberto } from "../../../src/schema";

const ehOrganizador = "auth.id != null && auth.id in data.ref('grupo.organizador.id')";
const ehMembro = "auth.id != null && auth.id in data.ref('grupo.participantes.usuario.id')";

export const sortear = command({
  entity: "sorteios",
  args: {
    grupo: command.link("grupos", { reverse: "sorteios", onDelete: "cascade", name: "sorteioGrupo" }),
    rodada: i.number(),
  },
  unique: { args: ["grupo", "rodada"], attr: "chave" },
  locks: "grupo",
  bind: { ehOrganizador, ehMembro },
  allow: {
    create: "ehOrganizador",
    view: "ehMembro || ehOrganizador",
    delete: "ehOrganizador",
    link: { grupo: "auth.id in linkedData.ref('organizador.id')" },
  },
  rateLimit: { limits: [{ capacity: 50, refill: { amount: 50, period: "1 hour", type: "greedy" } }] },
  result: i.json<{ pares: number }>(),
  errors: {
    GRUPO_INEXISTENTE: "O grupo não existe mais.",
    RODADA_INVALIDA: "Rodada inválida.",
    GRUPO_ENCERRADO: "O grupo está encerrado.",
  },
  rejected: {
    duplicate: "Já existe um pedido de sorteio para esta rodada.",
    rateLimited: "Muitos pedidos de sorteio em pouco tempo.",
  },
  defaultErrorMessage: "Não foi possível concluir o sorteio. Tente de novo.",
  deadline: "10m",
});

export const reabrir = command({
  entity: "reaberturas",
  args: { grupo: command.link("grupos", { reverse: "reaberturas", onDelete: "cascade" }) },
  bind: { ehOrganizador, semSorteioAberto: semCommandAberto(sortear, "grupo") },
  allow: {
    create: "ehOrganizador && semSorteioAberto",
    view: "ehOrganizador",
    delete: "ehOrganizador",
    link: { grupo: "auth.id in linkedData.ref('organizador.id')" },
  },
  defaultErrorMessage: "Não foi possível reabrir o grupo.",
});

const _schema = schema({
  entities: {
    $files: i.entity({
      path: i.string().unique().indexed(),
      url: i.string(),
    }),
    $users: i.entity({
      email: i.string().unique().indexed().optional(),
    }),
    grupos: i.entity({ titulo: i.string(), status: i.string() }),
    participantes: i.entity({ nome: i.string() }),
    notas: i.entity({
      chave: i.string().unique().indexed(),
      valor: i.json(),
      criadaEm: i.number(),
    }),
    // Command-shaped entity used by the InstantStore contract suite (hand-written: its `chave` and
    // `rodada` stay optional so the contract can seed rows without them).
    pedidos: i.entity({
      status: i.string().indexed(),
      createdAt: i.number().indexed(),
      availableAt: i.number().indexed().optional(),
      runAt: i.number().indexed().optional(),
      phase: i.string().optional(),
      result: i.json().optional(),
      errorCode: i.string().optional(),
      error: i.string().optional(),
      finishedAt: i.number().optional(),
      attempts: i.number(),
      version: i.string().optional(),
      deadlineAt: i.number().optional(),
      cancelRequested: i.boolean().optional(),
      rodada: i.number().optional(),
      chave: i.string().unique().indexed().optional(),
    }),
  },
  links: {
    pedidoGrupo: {
      forward: { on: "pedidos", has: "one", label: "grupo" },
      reverse: { on: "grupos", has: "many", label: "pedidos" },
    },
    grupoOrganizador: {
      forward: { on: "grupos", has: "one", label: "organizador" },
      reverse: { on: "$users", has: "many", label: "gruposOrganizados" },
    },
    participanteGrupo: {
      forward: { on: "participantes", has: "one", label: "grupo", onDelete: "cascade" },
      reverse: { on: "grupos", has: "many", label: "participantes" },
    },
    participanteUsuario: {
      forward: { on: "participantes", has: "one", label: "usuario" },
      reverse: { on: "$users", has: "many", label: "participacoes" },
    },
  },
  commands: { sortear, reabrir },
});

type _TestSchemaV2 = typeof _schema;
interface TestSchemaV2 extends _TestSchemaV2 {}
const testSchema: TestSchemaV2 = _schema;

export type { TestSchemaV2 };
export default testSchema;
