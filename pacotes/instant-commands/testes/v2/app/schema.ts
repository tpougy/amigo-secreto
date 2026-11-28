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
  },
  links: {},
});

type _TestSchemaV2 = typeof _schema;
interface TestSchemaV2 extends _TestSchemaV2 {}
// Extended with a marker property: the push must still recognize it as an InstantSchemaDef.
const schema: TestSchemaV2 = Object.assign(_schema, {
  commands: { x: { marker: true as const } },
});

export type { TestSchemaV2 };
export default schema;
