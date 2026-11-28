// Rules of the v2 test app. `notas.create` uses `request.time` (guarantee probed by garantias.test.ts).
import type { InstantRules } from "@instantdb/core";
import type { TestSchemaV2 } from "./schema";

const rules = {
  attrs: { allow: { create: "false" } },
  grupos: {
    allow: { view: "true", create: "false", update: "false", delete: "false" },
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
  icSteps: { allow: { view: "false", create: "false", update: "false", delete: "false" } },
  icRuns: { allow: { view: "false", create: "false", update: "false", delete: "false" } },
  icSchedules: { allow: { view: "false", create: "false", update: "false", delete: "false" } },
  icWorker: { allow: { view: "false", create: "false", update: "false", delete: "false" } },
} satisfies InstantRules<TestSchemaV2>;

export default rules;
