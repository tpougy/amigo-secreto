import { expect, test } from "bun:test";
import { i } from "@instantdb/core";
import { sortear, reabrir } from "../../testes/v2/app/schema";
import { command } from "./command";
import { semCommandAberto } from "./locks";

test("semCommandAberto negates pending/running on the reverse label", () => {
  const cel = semCommandAberto(sortear, "grupo");
  expect(cel).toBe("!('pending' in data.ref('grupo.sorteios.status') || 'running' in data.ref('grupo.sorteios.status'))");
  expect(cel).toContain("'pending' in data.ref('grupo.sorteios.status')");
  expect(cel).toContain("'running'");
});

test("without locks, the single link is used; a nested path is kept", () => {
  expect(semCommandAberto(reabrir, "participante.grupo")).toBe(
    "!('pending' in data.ref('participante.grupo.reaberturas.status') || 'running' in data.ref('participante.grupo.reaberturas.status'))",
  );
});

test("ambiguous without locks: throws", () => {
  const d = command({
    entity: "xs",
    args: { a: command.link("as", { reverse: "xs" }), b: command.link("bs", { reverse: "xs" }), n: i.number() },
    allow: { create: "true", view: "true" },
    defaultErrorMessage: "x",
  });
  expect(() => semCommandAberto(d, "a")).toThrow("declare `locks`");
});
