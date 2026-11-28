// Schema of the v2 test app (`instant-commands-teste-v2`). Standalone: does not import v1 src.
// Applied with testes/v2/push-app-teste.sh.
import { i } from "@instantdb/core";

const _schema = i.schema({
  entities: {
    $files: i.entity({
      path: i.string().unique().indexed(),
      url: i.string(),
    }),
    $users: i.entity({
      email: i.string().unique().indexed().optional(),
    }),
    grupos: i.entity({ titulo: i.string(), status: i.string() }),
    notas: i.entity({
      chave: i.string().unique().indexed(),
      valor: i.json(),
      criadaEm: i.number(),
    }),
    // Test command entity (InstantStore contract): engine command attributes + one arg + unique attr.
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
    // Engine entities, hand-written until Task 9's engineEntities() exists (same names/attrs).
    icSteps: i.entity({
      // Atomic "exactly once" fence (R9): `${runKey}:${name}`.
      key: i.string().unique(),
      runKey: i.string().indexed(),
      owner: i.string(),
      name: i.string(),
      // Optional: a step/`$end` output may be null, and the server refuses null on a required attr.
      output: i.json().optional(),
      outcome: i.json().optional(),
      createdAt: i.number().indexed(),
    }),
    icRuns: i.entity({
      // Atomic dedupe fence (R9): the run id.
      key: i.string().unique(),
      name: i.string(),
      scheduledFor: i.number(),
      status: i.string().indexed(),
      availableAt: i.number().indexed(),
      attempts: i.number(),
      errorCode: i.string().optional(),
      createdAt: i.number(),
      finishedAt: i.number().optional(),
    }),
    icSchedules: i.entity({
      name: i.string().unique().indexed(),
      schedule: i.string(),
      timezone: i.string().optional(),
      nextRunAt: i.number(),
      lastRunAt: i.number().optional(),
    }),
    icWorker: i.entity({
      slot: i.string().unique().indexed(),
      heartbeatAt: i.number(),
    }),
  },
  links: {
    pedidoGrupo: {
      forward: { on: "pedidos", has: "one", label: "grupo" },
      reverse: { on: "grupos", has: "many", label: "pedidos" },
    },
  },
});

type _TestSchemaV2 = typeof _schema;
interface TestSchemaV2 extends _TestSchemaV2 {}
// Extended with a marker property: the push must still recognize it as an InstantSchemaDef.
const schema: TestSchemaV2 = Object.assign(_schema, {
  commands: { x: { marker: true as const } },
});

export type { TestSchemaV2 };
export default schema;
