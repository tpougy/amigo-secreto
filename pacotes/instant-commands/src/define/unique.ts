// Unique reservations: the composite key `<id>:<int>` and the CEL check of the `create` rule.
import { isAttr, LinkArg, type CommandDecl, type CommandSpecV2 } from "./types";

/** Problems with `spec.unique`; empty when valid or absent. */
export function validateUnique(spec: CommandSpecV2, reserved: readonly string[]): string[] {
  const u = spec.unique;
  if (!u) return [];
  const problems: string[] = [];
  if (!Array.isArray(u.args) || u.args.length === 0) problems.push("unique.args must name at least one arg");
  for (const name of u.args ?? []) {
    const arg = spec.args[name];
    if (arg === undefined) problems.push(`unique.args: ${name} is not an arg`);
    else if (!(arg instanceof LinkArg) && !(isAttr(arg) && arg.valueType === "number")) {
      problems.push(`unique.args: ${name} must be a link or an integer number`);
    }
  }
  if (u.attr !== undefined) {
    if (u.attr in spec.args) problems.push(`unique.attr: "${u.attr}" is already an arg`);
    else if (reserved.includes(u.attr)) problems.push(`unique.attr: "${u.attr}" is a reserved name`);
  }
  return problems;
}

/** The unique value a client must write: link ids and integers in the declared order, joined by ':'. */
export function uniqueValue(decl: CommandDecl<any>, args: Record<string, unknown>): string {
  const spec = decl.spec as CommandSpecV2;
  if (!spec.unique) throw new Error(`command "${decl.name}" has no unique`);
  return spec.unique.args
    .map((name) => {
      const v = args[name];
      if (spec.args[name] instanceof LinkArg) {
        if (typeof v !== "string" || v === "") throw new Error(`unique: ${name} must be a non-empty id`);
        return v;
      }
      if (typeof v !== "number" || !Number.isInteger(v)) throw new Error(`unique: ${name} must be an integer`);
      return String(v);
    })
    .join(":");
}

/** CEL that holds when `data.<uniqueAttr>` equals the value computed from the row; null without `unique`. */
export function uniqueCheck(decl: CommandDecl<any>): string | null {
  const spec = decl.spec as CommandSpecV2;
  if (!spec.unique || !decl.uniqueAttr) return null;
  const links = spec.unique.args.filter((n) => spec.args[n] instanceof LinkArg);
  const parts = spec.unique.args.map((n) =>
    spec.args[n] instanceof LinkArg ? `data.ref('${n}.id')[0]` : `string(int(data.${n}))`,
  );
  const sizes = links.map((n) => `size(data.ref('${n}.id')) == 1`);
  return [...sizes, `data.${decl.uniqueAttr} == ${parts.join(" + ':' + ")}`].join(" && ");
}
