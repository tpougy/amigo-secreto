import { expect, test } from "bun:test";
import rules from "../../testes/v2/app/perms";
import testSchema from "../../testes/v2/app/schema";
import { CommandDefinitionError } from "../errors";
import { perms } from "./perms";

const r = rules as any;
const FALSE_ALL = { view: "false", create: "false", update: "false", delete: "false" };
const NULLS =
  "data.availableAt == null && data.runAt == null && data.version == null && data.deadlineAt == null && data.cancelRequested == null && data.finishedAt == null && data.phase == null && data.result == null && data.error == null && data.errorCode == null";

test("command rules: rate limit first, allow, unique check, client-only fields", () => {
  expect(r.sorteios).toEqual({
    bind: {
      ehOrganizador: "auth.id != null && auth.id in data.ref('grupo.organizador.id')",
      ehMembro: "auth.id != null && auth.id in data.ref('grupo.participantes.usuario.id')",
    },
    allow: {
      create: `rateLimit.sorteios.limit(auth.id) && (ehOrganizador) && size(data.ref('grupo.id')) == 1 && data.chave == data.ref('grupo.id')[0] + ':' + string(int(data.rodada)) && data.status == 'pending' && data.attempts == 0 && ${NULLS}`,
      view: "ehMembro || ehOrganizador",
      update: "false",
      delete: "ehOrganizador",
      link: { grupo: "actions.data == 'create' && (auth.id in linkedData.ref('organizador.id'))" },
      unlink: { grupo: "false" },
    },
  });
  expect(r.reaberturas.allow.create).toBe(
    `(ehOrganizador && semSorteioAberto) && data.status == 'pending' && data.attempts == 0 && ${NULLS}`,
  );
  expect(r.$rateLimits).toEqual({ sorteios: testSchema.commands.sortear.spec.rateLimit });
});

test("no createdAt rule (request.time is unusable on this server)", () => {
  expect(r.sorteios.allow.create).not.toContain("request.time");
});

test("reverse sides merged into the app's rules", () => {
  expect(r.grupos.allow.link).toEqual({ participantes: "true", sorteios: "true", reaberturas: "true" });
  expect(r.grupos.allow.unlink).toEqual({ participantes: "false", sorteios: "true", reaberturas: "true" });
  expect(r.grupos.allow.view).toBe("true");
});

test("engine entities: false for everything", () => {
  for (const e of ["icSteps", "icRuns", "icSchedules", "icWorker"]) expect(r[e]).toEqual({ allow: FALSE_ALL });
});

test("refuses a base that defines a command or engine entity; does not mutate base", () => {
  expect(() => perms(testSchema, { sorteios: { allow: { view: "true" } } } as any)).toThrow(CommandDefinitionError);
  expect(() => perms(testSchema, { icSteps: { allow: { view: "true" } } } as any)).toThrow(CommandDefinitionError);
  const base = { grupos: { allow: { view: "true" } } };
  perms(testSchema, base as any);
  expect(base).toEqual({ grupos: { allow: { view: "true" } } });
});
