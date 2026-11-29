// Registra o schema do app na `instant-commands/admin` (uma vez, no worker): tipa `Step<...>`,
// `s.db` e `Step<"sorteio">` nos handlers.
import type { AppSchema } from "@amigo/instant";

declare module "instant-commands/admin" {
  interface Register {
    schema: AppSchema;
  }
}
