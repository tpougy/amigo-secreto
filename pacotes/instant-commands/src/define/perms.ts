// `perms()`: the app's rules plus the rules generated for its commands and the engine entities.
// Reuses v1's `mergePerms` (rate limit first, update/unlink "false", link only at creation, reverse
// sides) and replaces each command's `create` with the v2 expression.
import type { InstantRules } from "@instantdb/core";
import type { Command } from "../command";
import { CommandDefinitionError } from "../errors";
import { mergePerms } from "../perms";
import { asV1Spec } from "./command";
import { CLIENT_NULL_ATTRS, ENGINE_ENTITIES } from "./fields";
import type { CommandDecl, CommandSpecV2 } from "./types";
import { uniqueCheck } from "./unique";

export { semCommandAberto } from "./locks";

const FALSE_ALL = { view: "false", create: "false", update: "false", delete: "false" } as const;

/**
 * The client's `create`: rate limit (first, so a denied request also spends a token), the app's
 * `allow.create`, the unique check, `status == 'pending'`, `attempts == 0` and every engine/outcome
 * field null. No `createdAt` rule: `request.time` is unusable on this server (the engine
 * normalizes a future `createdAt`).
 */
export function createRule(decl: CommandDecl<any>): string {
  const spec = decl.spec as CommandSpecV2;
  const terms = [
    ...(spec.rateLimit ? [`rateLimit.${spec.entity}.limit(auth.id)`] : []),
    `(${spec.allow.create})`,
    ...(uniqueCheck(decl) ? [uniqueCheck(decl)!] : []),
    "data.status == 'pending'",
    "data.attempts == 0",
    ...CLIENT_NULL_ATTRS.map((a) => `data.${a} == null`),
  ];
  return terms.join(" && ");
}

export function perms<S extends { commands: Record<string, CommandDecl<any>> }>(
  schema: S,
  base: InstantRules<any>,
): InstantRules<any> {
  const b = base as Record<string, unknown>;
  const problems = ENGINE_ENTITIES.filter((e) => e in b).map((e) => `perms already defines "${e}", which belongs to the engine`);
  if (problems.length > 0) throw new CommandDefinitionError("perms", problems);

  const decls = Object.values(schema.commands);
  const v1 = decls.map((d) => asV1Spec(d) as Command);
  const out = mergePerms(b, v1 as any) as Record<string, any>;
  for (const d of decls) out[d.entity].allow.create = createRule(d);
  for (const e of ENGINE_ENTITIES) out[e] = { allow: { ...FALSE_ALL } };
  return out as InstantRules<any>;
}
