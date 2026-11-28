import { expect, test } from "bun:test";
import { sortear, reabrir } from "../../testes/v2/app/schema";
import { uniqueCheck, uniqueValue } from "./unique";

test("uniqueValue joins link ids and integers in the declared order", () => {
  expect(uniqueValue(sortear, { grupo: "g1", rodada: 2 })).toBe("g1:2");
});

test("uniqueValue refuses a non-integer, a missing link and a command without unique", () => {
  expect(() => uniqueValue(sortear, { grupo: "g1", rodada: 2.5 })).toThrow("rodada must be an integer");
  expect(() => uniqueValue(sortear, { grupo: "", rodada: 2 })).toThrow("grupo must be a non-empty id");
  expect(() => uniqueValue(reabrir, { grupo: "g1" })).toThrow("has no unique");
});

test("uniqueCheck is the chaveCerta CEL", () => {
  expect(uniqueCheck(sortear)).toBe(
    "size(data.ref('grupo.id')) == 1 && data.chave == data.ref('grupo.id')[0] + ':' + string(int(data.rodada))",
  );
  expect(uniqueCheck(reabrir)).toBeNull();
});
