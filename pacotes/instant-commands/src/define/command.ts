// `command()`: declares a command inside the Instant schema. Pure data, browser-safe.
import { i, type DataAttrDef } from "@instantdb/core";
import { checkExpressions } from "../cel";
import type { CommandSpec, LinkSpec } from "../command";
import { CommandDefinitionError } from "../errors";
import { parseDuration } from "../engine/retry";
import { RESERVED_ARG_NAMES, STANDARD_ATTRS_V2 } from "./fields";
import { validateLocks } from "./locks";
import { isAttr, LinkArg, RESERVED_ERROR_CODES, type CommandDecl, type CommandSpecV2, type RejectedCode } from "./types";
import { validateUnique } from "./unique";

const DEFAULT_MAX_QUEUE_AGE = "1h";
const DEFAULT_UNIQUE_ATTR = "uniqueKey";
const REJECTED_CODES: readonly RejectedCode[] = ["duplicate", "rateLimited", "denied", "offline", "invalid"];
const UPPER_SNAKE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;

/** Default Instant link name for a link arg: `<entity><Arg>`. */
export function linkName(entity: string, arg: string, link: LinkArg): string {
  return link.name ?? `${entity}${arg.charAt(0).toUpperCase()}${arg.slice(1)}`;
}

/** The Instant links generated from the link args, by link name. */
export function linksOf(spec: CommandSpecV2): Record<string, LinkSpec> {
  const out: Record<string, LinkSpec> = {};
  for (const [arg, a] of Object.entries(spec.args ?? {})) {
    if (!(a instanceof LinkArg)) continue;
    out[linkName(spec.entity, arg, a)] = {
      forward: { on: spec.entity, has: "one", label: arg, ...(a.onDelete ? { onDelete: a.onDelete } : {}) },
      reverse: { on: a.target, has: "many", label: a.reverse },
    };
  }
  return out;
}

/** The flat rule shape of a declaration (links, fields, bind, allow), for the CEL checks and the rule generation. */
export function toRuleSpec(decl: CommandDecl<any>): CommandSpec {
  const spec = decl.spec as CommandSpecV2;
  const fields: Record<string, DataAttrDef<any, any, any, any>> = {};
  for (const [k, a] of Object.entries(spec.args ?? {})) if (isAttr(a)) fields[k] = a;
  for (const k of STANDARD_ATTRS_V2) fields[k] ??= i.string().optional();
  if (decl.uniqueAttr) fields[decl.uniqueAttr] = i.string();
  return {
    name: decl.name,
    entity: spec.entity,
    fields,
    links: linksOf(spec),
    ...(spec.bind ? { bind: spec.bind } : {}),
    allow: spec.allow,
    ...(spec.rateLimit ? { rateLimit: spec.rateLimit } : {}),
  };
}

function duration(field: string, v: unknown, problems: string[]): number | null {
  try {
    return parseDuration(v as string);
  } catch (e) {
    problems.push(`${field}: ${(e as Error).message}`);
    return null;
  }
}

function validate(spec: CommandSpecV2): string[] {
  const problems: string[] = [];
  if (typeof spec.entity !== "string" || spec.entity === "") problems.push("entity is required");

  const links: [string, LinkArg][] = [];
  for (const [name, a] of Object.entries(spec.args ?? {})) {
    if (RESERVED_ARG_NAMES.includes(name)) problems.push(`args.${name}: "${name}" is a reserved name`);
    if (a instanceof LinkArg) {
      links.push([name, a]);
      if (!a.target) problems.push(`args.${name}: link target is required`);
      if (!a.reverse) problems.push(`args.${name}: link reverse is required`);
    } else if (!isAttr(a)) {
      problems.push(`args.${name}: must be an i.* attribute or command.link(...)`);
    }
  }

  problems.push(...validateUnique(spec, RESERVED_ARG_NAMES), ...validateLocks(spec));

  for (const code of Object.keys(spec.errors ?? {})) {
    if ((RESERVED_ERROR_CODES as readonly string[]).includes(code)) problems.push(`errors.${code}: code is reserved`);
    else if (!UPPER_SNAKE.test(code)) problems.push(`errors.${code}: code must be UPPER_SNAKE`);
  }
  for (const key of Object.keys(spec.rejected ?? {})) {
    if (!(REJECTED_CODES as readonly string[]).includes(key)) {
      problems.push(`rejected.${key} is not one of ${REJECTED_CODES.join(", ")}`);
    }
  }
  if (typeof spec.defaultErrorMessage !== "string" || spec.defaultErrorMessage === "") {
    problems.push("defaultErrorMessage is required");
  }
  if (spec.expiredMessage !== undefined && (typeof spec.expiredMessage !== "string" || spec.expiredMessage === "")) {
    problems.push("expiredMessage must be a non-empty string");
  }

  for (const key of ["update", "unlink"]) {
    if (key in spec.allow) problems.push(`allow.${key} is not allowed: it is always "false"`);
  }
  const labels = new Set(links.map(([n]) => n));
  for (const key of Object.keys(spec.allow.link ?? {})) {
    if (!labels.has(key)) problems.push(`allow.link.${key} is not a link arg`);
  }
  if (links.some(([, l]) => l.onDelete === "cascade") && spec.allow.delete === undefined) {
    problems.push(`allow.delete is required when a link has onDelete: "cascade"`);
  }
  return problems;
}

function declare<const S extends CommandSpecV2>(spec: S): CommandDecl<S> {
  const problems = validate(spec);
  const deadlineMs = spec.deadline === undefined ? null : duration("deadline", spec.deadline, problems);
  const maxQueueAgeMs =
    spec.maxQueueAge === null ? null : duration("maxQueueAge", spec.maxQueueAge ?? DEFAULT_MAX_QUEUE_AGE, problems);
  const decl = {
    spec,
    entity: spec.entity,
    name: spec.name ?? spec.entity,
    uniqueAttr: spec.unique ? (spec.unique.attr ?? DEFAULT_UNIQUE_ATTR) : null,
    deadlineMs,
    maxQueueAgeMs,
  } as CommandDecl<S>;
  problems.push(...checkExpressions(toRuleSpec(decl)));
  if (problems.length > 0) throw new CommandDefinitionError(decl.name, problems);
  return decl;
}

function link<const T extends string, const R extends string, const N extends string | undefined = undefined>(
  target: T,
  o: { reverse: R; onDelete?: "cascade"; name?: N },
): LinkArg<T, R, N> {
  return new LinkArg(target, o.reverse, o.onDelete, o.name as N);
}

/** Declares a command (validated now; throws `CommandDefinitionError` with every problem at once). */
export const command: typeof declare & { link: typeof link } = Object.assign(declare, { link });
