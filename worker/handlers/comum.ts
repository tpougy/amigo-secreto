// O que os handlers, crons e workflows do worker compartilham.
import type { InstantAdminDatabase } from "@instantdb/admin";
import type { AppSchema } from "@amigo/instant";

export type AdminDb = InstantAdminDatabase<AppSchema>;
