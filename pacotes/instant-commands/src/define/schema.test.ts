import { expect, test } from "bun:test";
import { i } from "@instantdb/core";
import testSchema, { sortear, reabrir } from "../../testes/v2/app/schema";
import { CommandDefinitionError } from "../errors";
import { command } from "./command";
import { engineEntities, schema } from "./schema";

const attrs = (e: string) => (testSchema.entities as any)[e].attrs;

test("the instance stays an InstantSchemaDef, with the commands attached", () => {
  expect(testSchema.constructor.name).toBe("InstantSchemaDef");
  expect(testSchema.commands.sortear).toBe(sortear);
  expect(testSchema.commands.reabrir).toBe(reabrir);
  expect(sortear.name).toBe("sortear");
});

test("command entity: standard attrs, data args and the unique attr", () => {
  const a = attrs("sorteios");
  expect(Object.keys(a).sort()).toEqual(
    [
      "attempts", "availableAt", "cancelRequested", "chave", "createdAt", "deadlineAt", "error", "errorCode",
      "finishedAt", "phase", "result", "rodada", "runAt", "status", "version",
    ],
  );
  expect(a.status).toEqual(i.string().indexed());
  // Same types as production's v1 (R13): the v2 push is additions-only.
  expect(a.createdAt).toEqual(i.date().indexed());
  expect(a.attempts).toEqual(i.number());
  expect(a.availableAt).toEqual(i.number().indexed().optional());
  expect(a.runAt).toEqual(i.number().indexed().optional());
  for (const k of ["phase", "errorCode", "error", "version"]) expect(a[k]).toEqual(i.string().optional());
  expect(a.finishedAt).toEqual(i.date().optional());
  expect(a.deadlineAt).toEqual(i.number().optional());
  expect(a.result).toEqual(i.json().optional());
  expect(a.cancelRequested).toEqual(i.boolean().optional());
  expect(a.chave).toEqual(i.string().unique());
  expect(a.rodada).toEqual(i.number());
  expect(Object.keys(attrs("reaberturas"))).not.toContain("uniqueKey");
});

test("link args become Instant links", () => {
  expect((testSchema.links as any).sorteioGrupo).toEqual({
    forward: { on: "sorteios", has: "one", label: "grupo", onDelete: "cascade" },
    reverse: { on: "grupos", has: "many", label: "sorteios" },
  });
  expect((testSchema.links as any).reaberturasGrupo).toEqual({
    forward: { on: "reaberturas", has: "one", label: "grupo", onDelete: "cascade" },
    reverse: { on: "grupos", has: "many", label: "reaberturas" },
  });
  expect((testSchema.entities as any).grupos.links.sorteios).toEqual({ entityName: "sorteios", cardinality: "many" });
});

// The engine entities as InstantStore reads them (copied from the hand-written schema of Tasks 2–8).
test("engineEntities matches what InstantStore reads", () => {
  const expected = {
    icSteps: i.entity({
      key: i.string().unique(),
      runKey: i.string().indexed(),
      owner: i.string(),
      name: i.string(),
      output: i.json().optional(),
      outcome: i.json().optional(),
      createdAt: i.number().indexed(),
    }),
    icRuns: i.entity({
      key: i.string().unique(),
      name: i.string(),
      scheduledFor: i.number(),
      status: i.string().indexed(),
      availableAt: i.number().indexed(),
      attempts: i.number(),
      errorCode: i.string().optional(),
      createdAt: i.number(),
      finishedAt: i.number().optional(),
    }),
    icSchedules: i.entity({
      name: i.string().unique().indexed(),
      schedule: i.string(),
      timezone: i.string().optional(),
      nextRunAt: i.number(),
      lastRunAt: i.number().optional(),
    }),
    icWorker: i.entity({ slot: i.string().unique().indexed(), heartbeatAt: i.number() }),
  };
  expect(engineEntities()).toEqual(expected);
  for (const e of Object.keys(expected)) expect(attrs(e)).toEqual((expected as any)[e].attrs);
  for (const e of Object.keys(expected)) expect((testSchema.entities as any)[e].links).toEqual({});
});

const mini = (entity: string) =>
  command({ entity, args: { n: i.number() }, allow: { create: "true", view: "true" }, defaultErrorMessage: "x" });

test("schema() refuses entity clashes", () => {
  expect(() => schema({ entities: { xs: i.entity({}) }, commands: { a: mini("xs") } })).toThrow(CommandDefinitionError);
  expect(() => schema({ entities: {}, commands: { a: mini("xs"), b: mini("xs") } })).toThrow(CommandDefinitionError);
  expect(() => schema({ entities: {}, commands: { a: mini("icSteps") } })).toThrow(CommandDefinitionError);
});

test("schema() refuses a link to an unknown entity and link name clashes", () => {
  const d = command({
    entity: "ys",
    args: { g: command.link("nada", { reverse: "ys" }) },
    allow: { create: "true", view: "true" },
    defaultErrorMessage: "x",
  });
  expect(() => schema({ entities: {}, commands: { d } })).toThrow('links to "nada", which is not an entity');
  const e = command({
    entity: "zs",
    args: { g: command.link("gs", { reverse: "zs", name: "l" }) },
    allow: { create: "true", view: "true" },
    defaultErrorMessage: "x",
  });
  const links = { l: { forward: { on: "gs", has: "one", label: "a" }, reverse: { on: "gs", has: "many", label: "b" } } } as const;
  expect(() => schema({ entities: { gs: i.entity({}) }, links, commands: { e } })).toThrow('link "l"');
});
