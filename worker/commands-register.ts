// Registra o schema do app na `instant-commands/admin` (uma vez, no worker): tipa `Passo<...>`,
// `s.db` e `Passo<"sorteio">` nos handlers.
import type { AppSchema } from "@amigo/instant";

declare module "instant-commands/admin" {
  interface Register {
    schema: AppSchema;
  }
}
