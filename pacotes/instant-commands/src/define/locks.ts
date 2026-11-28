// Locks: while a command is open (`pending` or `running`), the app's rules refuse changes to what
// the command uses. `semCommandAberto` is the CEL those rules include.
import { CommandDefinitionError } from "../errors";
import { LinkArg, type CommandDecl, type CommandSpecV2 } from "./types";

/** Problems with `spec.locks`; empty when valid or absent. */
export function validateLocks(spec: CommandSpecV2): string[] {
  if (spec.locks === undefined) return [];
  const problems: string[] = [];
  if (!(spec.args[spec.locks] instanceof LinkArg)) problems.push(`locks: "${spec.locks}" must name a link arg`);
  if (spec.deadline === undefined) problems.push("locks requires deadline");
  return problems;
}

/**
 * CEL "no open command of `decl` under `path`": `path` leads (from the rule's `data`) to the target
 * entity of the command's `locks` link (or of its only link), whose reverse label lists the commands.
 */
export function semCommandAberto(decl: CommandDecl<any>, path: string): string {
  const spec = decl.spec as CommandSpecV2;
  let link: LinkArg | undefined;
  if (spec.locks !== undefined) link = spec.args[spec.locks] as LinkArg;
  else {
    const links = Object.values(spec.args).filter((a): a is LinkArg => a instanceof LinkArg);
    if (links.length === 1) link = links[0];
  }
  if (!link) {
    throw new CommandDefinitionError(decl.name, [
      "semCommandAberto: the command has several links (or none); declare `locks` to choose one",
    ]);
  }
  const ref = `data.ref('${path}.${link.reverse}.status')`;
  return `!('pending' in ${ref} || 'running' in ${ref})`;
}
