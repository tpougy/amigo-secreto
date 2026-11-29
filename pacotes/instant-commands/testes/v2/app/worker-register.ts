// Registers the v2 test schema with instant-commands/admin, so `Passo<...>`, `s.db` and `Passo<"name">` are
// typed (an app does the same once, in its worker, with `declare module "instant-commands/admin"`).
import type { TestSchemaV2 } from "./schema";

declare module "../../../src/admin" {
  interface Register {
    schema: TestSchemaV2;
  }
}
