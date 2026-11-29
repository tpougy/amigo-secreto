import type { DataAttrDef } from "@instantdb/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";

// The flat rule shape of a command (fields, links, bind, allow), derived from a declaration by
// `toRuleSpec` (define/command.ts). The CEL checks, the rule generation and the input validation read it.

declare const COMMAND_BRAND: unique symbol;

export type LinkSpec = {
  forward: { on: string; has: "one"; label: string; onDelete?: "cascade" };
  reverse: { on: string; has: "many"; label: string };
};

type ResultSpec = DataAttrDef<any, any, any, any> | StandardSchemaV1;

export type CommandSpec = {
  name: string;
  entity: string;
  fields?: Record<string, DataAttrDef<any, any, any, any>>;
  links?: Record<string, LinkSpec>;
  bind?: Record<string, string>;
  allow: { create: string; view: string; delete?: string; link?: Record<string, string> };
  rateLimit?: {
    limits: { capacity: number; refill?: { amount?: number; period?: string; type?: "interval" | "greedy" } }[];
  };
  result?: ResultSpec;
};

export type Command<S extends CommandSpec = CommandSpec> = S & { readonly [COMMAND_BRAND]: true };
