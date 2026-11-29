// Ponte temporária (até as Tarefas 3, 5 e 7 da migração para o motor do instant-commands): os
// commands moram em schema.ts (`schema.commands.*`, declarações v2). Aqui eles são reexportados
// com os nomes de antes (`sorteio`, `reabertura`, `exclusaoConta`) e, além da declaração v2,
// carregam a forma v1 (`fields`, `links`, `result`...) que o worker, o front, os scripts e os
// testes ainda usam (`sendCommand`, `defineHandler`). Importável no navegador.
import { i, type DataAttrDef } from "@instantdb/core";
import type { Command, CommandDecl, LinkArg } from "instant-commands";
import schema from "./schema";

type SpecOf<D> = D extends CommandDecl<infer S> ? S : never;
type ArgsOf<D> = SpecOf<D>["args"];

/** `fields` v1: os args de dado mais o atributo do `unique` (texto obrigatório). */
type CamposV1<D> = {
  [K in keyof ArgsOf<D> as ArgsOf<D>[K] extends LinkArg<any, any, any> ? never : K]: ArgsOf<D>[K];
} & (SpecOf<D> extends { unique: { attr: infer U extends string } }
  ? { [K in U]: DataAttrDef<string, true, false, true> }
  : {});

/** `links` v1: um link por arg de link (só o rótulo importa para os tipos de entrada). */
type LinksV1<D> = {
  [K in keyof ArgsOf<D> & string as ArgsOf<D>[K] extends LinkArg<any, any, any> ? K : never]: ArgsOf<D>[K] extends LinkArg<
    infer T,
    infer R,
    any
  >
    ? {
        forward: { on: SpecOf<D>["entity"]; has: "one"; label: K; onDelete?: "cascade" };
        reverse: { on: T; has: "many"; label: R };
      }
    : never;
};

type ComV1<D, N extends string> = D &
  Command<{
    name: N;
    entity: SpecOf<D>["entity"];
    fields: CamposV1<D>;
    links: LinksV1<D>;
    allow: SpecOf<D>["allow"];
    result: SpecOf<D>["result"];
  }>;

/** A declaração v2 com os campos da forma v1 por cima (mesmos `name`, `entity`, `spec`). */
function comV1<const N extends string, D extends CommandDecl<any>>(nome: N, decl: D): ComV1<D, N> {
  const spec = decl.spec;
  const fields: Record<string, unknown> = {};
  const links: Record<string, unknown> = {};
  for (const [k, a] of Object.entries(spec.args) as [string, any][]) {
    if (a?.kind === "link") {
      links[a.name ?? k] = {
        forward: { on: spec.entity, has: "one", label: k, ...(a.onDelete ? { onDelete: a.onDelete } : {}) },
        reverse: { on: a.target, has: "many", label: a.reverse },
      };
    } else fields[k] = a;
  }
  if (decl.uniqueAttr) fields[decl.uniqueAttr] = i.string().unique();
  return {
    ...decl,
    name: nome,
    entity: spec.entity,
    fields,
    links,
    ...(spec.bind ? { bind: spec.bind } : {}),
    allow: spec.allow,
    ...(spec.rateLimit ? { rateLimit: spec.rateLimit } : {}),
    ...(spec.result ? { result: spec.result } : {}),
  } as unknown as ComV1<D, N>;
}

export const sorteio = comV1("sorteio", schema.commands.sorteio);
export const reabertura = comV1("reabertura", schema.commands.reabertura);
export const exclusaoConta = comV1("exclusao-conta", schema.commands["exclusao-conta"]);

export const commands = [sorteio, reabertura, exclusaoConta] as const;
