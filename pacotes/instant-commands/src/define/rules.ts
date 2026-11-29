// The rules each command needs, merged into the app's base: rate limit first, update/unlink "false",
// link only at creation, the reverse sides of its links. `perms()` (define/perms.ts) then replaces
// each command's `create` with the full expression.
import type { Command } from "../command";
import { CommandDefinitionError } from "../errors";

/** Throws `CommandDefinitionError` when two commands share an entity or a name. */
function assertUnique(commands: readonly Command[]): void {
  const problems: string[] = [];
  for (const key of ["entity", "name"] as const) {
    const seen = new Set<string>();
    for (const c of commands) {
      if (seen.has(c[key])) problems.push(`${key} "${c[key]}" is used by more than one command`);
      seen.add(c[key]);
    }
  }
  if (problems.length > 0) throw new CommandDefinitionError("commands", problems);
}

type Rules = Record<string, any>;

function isObject(v: unknown): v is Rules {
  return typeof v === "object" && v !== null;
}

/** Returns `base` plus the rules each command needs. Does not mutate `base`; throws on any clash. */
export function mergePerms(base: Record<string, unknown>, list: readonly Command[]): Rules {
  const out: Rules = { ...base };
  const rateLimits: Rules = isObject(base.$rateLimits) ? { ...base.$rateLimits } : {};
  let addedRateLimit = false;
  const problems: string[] = [];

  // Copy-on-write for each base entity we touch, so the caller's object stays intact.
  const reverseEntity = (name: string): Rules => {
    const prev = isObject(out[name]) ? out[name] : {};
    const allow = isObject(prev.allow) ? prev.allow : {};
    const next = {
      ...prev,
      allow: {
        ...allow,
        link: { ...(isObject(allow.link) ? allow.link : {}) },
        unlink: { ...(isObject(allow.unlink) ? allow.unlink : {}) },
      },
    };
    out[name] = next;
    return next.allow;
  };

  assertUnique(list);

  // Command sides first, then the reverse sides, so a link pointing at another command's entity is
  // merged into that command's block whatever the order of the list.
  const accepted: Command[] = [];
  for (const c of list) {
    if (c.entity in base) {
      problems.push(`perms already defines "${c.entity}", which belongs to command "${c.name}"`);
      continue;
    }
    if (c.rateLimit && c.entity in rateLimits) {
      problems.push(`perms already defines "$rateLimits.${c.entity}", which belongs to command "${c.name}"`);
      continue;
    }

    const link: Record<string, string> = {};
    const unlink: Record<string, string> = {};
    for (const l of Object.values(c.links ?? {})) {
      link[l.forward.label] = `actions.data == 'create' && (${c.allow.link?.[l.forward.label] ?? "true"})`;
      unlink[l.forward.label] = "false";
    }

    const rate = c.rateLimit ? `rateLimit.${c.entity}.limit(auth.id) && ` : "";
    out[c.entity] = {
      ...(c.bind ? { bind: c.bind } : {}),
      allow: {
        create: `${rate}(${c.allow.create}) && data.status == 'pending' && data.attempts == 0 && data.error == null && data.result == null && data.finishedAt == null`,
        view: c.allow.view,
        update: "false",
        delete: c.allow.delete ?? "false",
        link,
        unlink,
      },
    };
    if (c.rateLimit) {
      rateLimits[c.entity] = c.rateLimit;
      addedRateLimit = true;
    }
    accepted.push(c);
  }

  for (const c of accepted) {
    for (const l of Object.values(c.links ?? {})) {
      const allow = reverseEntity(l.reverse.on);
      for (const [side, map] of [["link", allow.link], ["unlink", allow.unlink]] as const) {
        if (l.reverse.label in map) {
          problems.push(
            `perms already defines "${l.reverse.on}.allow.${side}.${l.reverse.label}", which belongs to command "${c.name}"`,
          );
        }
        map[l.reverse.label] = "true";
      }
    }
  }

  if (problems.length > 0) throw new CommandDefinitionError("mergePerms", problems);
  if (addedRateLimit) out.$rateLimits = rateLimits;
  return out;
}
