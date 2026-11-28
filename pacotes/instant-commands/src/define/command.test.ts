import { expect, test } from "bun:test";
import { i } from "@instantdb/core";
import { CommandDefinitionError } from "../errors";
import { command } from "./command";
import { LinkArg, type CommandSpecV2 } from "./types";

const base = (over: Partial<CommandSpecV2> = {}): CommandSpecV2 => ({
  entity: "sorteios",
  args: {
    grupo: command.link("grupos", { reverse: "sorteios" }),
    rodada: i.number(),
    titulo: i.string(),
  },
  allow: { create: "true", view: "true" },
  defaultErrorMessage: "Falhou.",
  ...over,
});

function problem(spec: CommandSpecV2, message: string) {
  let err: unknown;
  try {
    command(spec);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(CommandDefinitionError);
  expect((err as CommandDefinitionError).problems).toContain(message);
}

test("command.link builds a LinkArg", () => {
  const l = command.link("grupos", { reverse: "sorteios", onDelete: "cascade", name: "sorteioGrupo" });
  expect(l).toBeInstanceOf(LinkArg);
  expect(l).toMatchObject({ target: "grupos", reverse: "sorteios", onDelete: "cascade", name: "sorteioGrupo" });
});

test("a valid declaration resolves unique attr, deadline and maxQueueAge", () => {
  const d = command(
    base({ unique: { args: ["grupo", "rodada"], attr: "chave" }, locks: "grupo", deadline: "10m", maxQueueAge: "2h" }),
  );
  expect(d.entity).toBe("sorteios");
  expect(d.uniqueAttr).toBe("chave");
  expect(d.deadlineMs).toBe(600_000);
  expect(d.maxQueueAgeMs).toBe(7_200_000);
  expect(d.name).toBe("sorteios");
});

test("defaults: unique attr uniqueKey, maxQueueAge 1h, null keeps no limit, no deadline", () => {
  const d = command(base({ unique: { args: ["grupo"] } }));
  expect(d.uniqueAttr).toBe("uniqueKey");
  expect(d.maxQueueAgeMs).toBe(3_600_000);
  expect(d.deadlineMs).toBeNull();
  expect(command(base({ maxQueueAge: null })).maxQueueAgeMs).toBeNull();
  expect(command(base()).uniqueAttr).toBeNull();
});

test("unique.args: only links or numbers", () => {
  problem(base({ unique: { args: ["grupo", "titulo"] } }), "unique.args: titulo must be a link or an integer number");
  problem(base({ unique: { args: ["nada"] } }), "unique.args: nada is not an arg");
  problem(base({ unique: { args: [] } }), "unique.args must name at least one arg");
});

test("unique.attr may not clash with args or standard attrs", () => {
  problem(base({ unique: { args: ["grupo"], attr: "titulo" } }), 'unique.attr: "titulo" is already an arg');
  problem(base({ unique: { args: ["grupo"], attr: "status" } }), 'unique.attr: "status" is a reserved name');
});

test("locks must name a link arg and requires deadline", () => {
  problem(base({ locks: "rodada", deadline: "1m" }), 'locks: "rodada" must name a link arg');
  problem(base({ locks: "nada", deadline: "1m" }), 'locks: "nada" must name a link arg');
  problem(base({ locks: "grupo" }), "locks requires deadline");
});

test("errors: UPPER_SNAKE codes, reserved codes refused", () => {
  problem(base({ errors: { grupoSumiu: "x" } }), 'errors.grupoSumiu: code must be UPPER_SNAKE');
  problem(base({ errors: { "GRUPO-X": "x" } }), 'errors.GRUPO-X: code must be UPPER_SNAKE');
  for (const c of ["UNEXPECTED", "EXPIRED", "CANCELLED"]) problem(base({ errors: { [c]: "x" } }), `errors.${c}: code is reserved`);
  expect(() => command(base({ errors: { GRUPO_INEXISTENTE: "x", RODADA_2: "y" } }))).not.toThrow();
});

test("defaultErrorMessage is required", () => {
  problem(base({ defaultErrorMessage: "" }), "defaultErrorMessage is required");
  problem({ ...base(), defaultErrorMessage: undefined } as any, "defaultErrorMessage is required");
});

test("deadline and maxQueueAge are parsed at declaration time", () => {
  problem(base({ deadline: "10 minutos" }), 'deadline: Invalid duration: "10 minutos" (expected e.g. "100ms", "1s", "5m", "2h", "7d")');
  problem(base({ maxQueueAge: "x" }), 'maxQueueAge: Invalid duration: "x" (expected e.g. "100ms", "1s", "5m", "2h", "7d")');
});

test("args: reserved names, unknown kinds", () => {
  problem(base({ args: { status: i.string() } }), 'args.status: "status" is a reserved name');
  problem(base({ args: { id: i.string() } }), 'args.id: "id" is a reserved name');
  problem(base({ args: { x: { foo: 1 } as any } }), "args.x: must be an i.* attribute or command.link(...)");
});

test("rejected: only known codes", () => {
  problem(base({ rejected: { outro: "x" } as any }), 'rejected.outro is not one of duplicate, rateLimited, denied, offline, invalid');
});

test("allow: update/unlink refused, link keys must be link args, cascade requires delete", () => {
  problem(base({ allow: { create: "true", view: "true", update: "true" } as any }), 'allow.update is not allowed: it is always "false"');
  problem(base({ allow: { create: "true", view: "true", link: { rodada: "true" } } }), "allow.link.rodada is not a link arg");
  problem(
    base({ args: { grupo: command.link("grupos", { reverse: "sorteios", onDelete: "cascade" }) } }),
    'allow.delete is required when a link has onDelete: "cascade"',
  );
});

test("CEL checks: unknown identifiers and data.ref roots", () => {
  problem(base({ allow: { create: "ehDono", view: "true" } }), 'allow.create uses "ehDono", which is neither a CEL word nor a bind alias');
  problem(
    base({ bind: { x: "auth.id in data.ref('dono.id')" }, allow: { create: "x", view: "true" } }),
    "bind.x has data.ref('dono...'), but \"dono\" is not a link label or a field",
  );
  expect(() =>
    command(base({ bind: { x: "auth.id in data.ref('grupo.organizador.id') && data.rodada > 0" }, allow: { create: "x", view: "true" } })),
  ).not.toThrow();
});

test("reports every problem at once, named after the command", () => {
  try {
    command(base({ name: "sorteio", locks: "rodada", errors: { x: "y" } }));
    throw new Error("did not throw");
  } catch (e) {
    expect((e as Error).message).toStartWith('Invalid command "sorteio"');
    expect((e as CommandDefinitionError).problems.length).toBeGreaterThanOrEqual(3);
  }
});
