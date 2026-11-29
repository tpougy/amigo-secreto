// A command in the flat rule shape (`CommandSpec`), for the unit tests of the rule generation, the
// input validation and the result validation.
import { i } from "@instantdb/core";
import { z } from "zod";
import type { Command, CommandSpec } from "../src/command";

export const ruleSpec = <const S extends CommandSpec>(spec: S): Command<S> => spec as Command<S>;

export const sortear = ruleSpec({
  name: "sortear",
  entity: "sorteios",
  fields: {
    rodada: i.number(),
    chave: i.string().unique(),
  },
  links: {
    sorteioGrupo: {
      forward: { on: "sorteios", has: "one", label: "grupo", onDelete: "cascade" },
      reverse: { on: "grupos", has: "many", label: "sorteios" },
    },
  },
  bind: {
    ehOrganizador: "auth.id in data.ref('grupo.organizador.id')",
    ehMembro: "auth.id in data.ref('grupo.participantes.usuario.id')",
  },
  allow: {
    create: "ehOrganizador && data.rodada > 0",
    view: "ehOrganizador || ehMembro",
    delete: "ehOrganizador",
    link: { grupo: "auth.id in linkedData.ref('organizador.id')" },
  },
  rateLimit: { limits: [{ capacity: 5, refill: { amount: 5, period: "1 hour", type: "greedy" } }] },
  result: z.object({ pares: z.number().int() }),
});
