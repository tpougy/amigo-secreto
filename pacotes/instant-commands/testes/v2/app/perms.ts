// Rules of the v2 test app: the app's own rules plus what `perms()` generates for the commands
// (`sorteios`, `reaberturas`) and the engine entities. `notas.create` uses `request.time`
// (guarantee probed by garantias.test.ts).
import type { InstantRules } from "@instantdb/core";
import { perms, semCommandAberto } from "../../../src/perms";
import schema, { sortear, type TestSchemaV2 } from "./schema";

const base = {
  attrs: { allow: { create: "false" } },
  grupos: {
    allow: {
      view: "true",
      create: "false",
      update: "false",
      delete: "false",
      link: { participantes: "true" },
      unlink: { participantes: "false" },
    },
  },
  participantes: {
    bind: { semSorteioAberto: semCommandAberto(sortear, "grupo") },
    allow: {
      view: "true",
      create: "auth.id != null && semSorteioAberto",
      update: "false",
      delete: "false",
      link: { grupo: "actions.data == 'create'" },
      unlink: { grupo: "false" },
    },
  },
  notas: {
    allow: {
      view: "true",
      create: "timestamp(data.criadaEm / 1000) <= request.time + duration('1m')",
      update: "false",
      delete: "false",
    },
  },
  pedidos: { allow: { view: "false", create: "false", update: "false", delete: "false" } },
} satisfies InstantRules<TestSchemaV2>;

const rules: InstantRules<TestSchemaV2> = perms(schema, base);

export default rules;
