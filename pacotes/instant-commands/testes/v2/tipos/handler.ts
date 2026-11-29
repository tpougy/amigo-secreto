// Type test: `handler()` types steps, `fail` codes, `ctx.steps.*` arguments and the `run` result from the
// declaration; `init` of instant-commands/admin keeps the admin SDK types and adds the worker methods.
import { id } from "@instantdb/admin";
import { cron, handler, init, type Passo } from "../../../src/admin";
import schema, { reabrir, sortear } from "../app/schema";
import "../app/worker-register";

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const yes = <_T extends true>() => {};

type Carga = { grupoId: string; rodada: number; participantes: string[] };

async function carregar(s: Passo<typeof sortear>, grupo: string, rodada: number): Promise<Carga> {
  // s.db is the admin db typed with the registered schema.
  const { grupos } = await s.db.query({ grupos: { $: { where: { id: grupo } }, participantes: {} } });
  const g = grupos[0];
  if (!g) return s.fail("GRUPO_INEXISTENTE");
  // @ts-expect-error not a declared error code
  if (g.status === "x") return s.fail("NAO_EXISTE");
  // @ts-expect-error reserved codes are the engine's, not the handler's
  if (g.status === "y") return s.fail("UNEXPECTED");
  yes<Eq<typeof g.titulo, string>>();
  return { grupoId: g.id, rodada, participantes: g.participantes.map((p) => p.id) };
}

function gravar(s: Passo<"sortear">, carga: Carga) {
  // @ts-expect-error `done` takes the declared result
  s.done([], { pares: "x" });
  return s.done([s.db.tx.grupos[carga.grupoId]!.update({ status: "sorteado" }, { upsert: false })], {
    pares: carga.participantes.length,
  });
}

function marcar(s: Passo<typeof sortear>, n: number) {
  return s.commit([s.db.tx.notas[id()]!.create({ chave: "k", valor: n, criadaEm: 1 })], { marcados: n });
}

const def = handler(sortear, {
  retry: "longo",
  queue: { by: "grupo" },
  steps: { carregar, gravar, marcar },
  async run(ctx, args) {
    yes<Eq<typeof args, { grupo: string; rodada: number }>>();
    const carga = await ctx.steps.carregar(args.grupo, args.rodada);
    yes<Eq<typeof carga, Carga>>();
    // @ts-expect-error `carregar` takes (grupo, rodada) without `s`
    await ctx.steps.carregar(ctx, args.grupo, args.rodada);
    // @ts-expect-error `rodada` is a number
    await ctx.steps.carregar(args.grupo, "1");
    // @ts-expect-error missing `rodada`
    await ctx.steps.carregar(args.grupo);
    const m = await ctx.steps.marcar(2);
    yes<Eq<typeof m, { marcados: number }>>();
    const pontual = await ctx.step("pontual", (_s, x: number) => x + 1, 1);
    yes<Eq<typeof pontual, number>>();
    await ctx.sleep("1s");
    ctx.progress("sorteando");
    ctx.schedule.after("1h", schema.commands.reabrir, { grupo: args.grupo }, { key: "r" });
    // @ts-expect-error args of the scheduled command
    ctx.schedule.after("1h", schema.commands.reabrir, { outro: 1 }, { key: "r" });
    return ctx.steps.gravar(carga);
  },
  onFailure(f) {
    yes<Eq<typeof f.code, "GRUPO_INEXISTENTE" | "RODADA_INVALIDA" | "GRUPO_ENCERRADO" | "UNEXPECTED" | "EXPIRED" | "CANCELLED">>();
    return [];
  },
});
void def;

// The value returned by `run` must match `result`.
handler(sortear, {
  steps: {},
  async run() {
    return { pares: 1 };
  },
});
handler(sortear, {
  steps: {},
  // @ts-expect-error `pares` is a number
  async run() {
    return { pares: "x" };
  },
});
handler(reabrir, {
  steps: {},
  async run() {},
});
handler(sortear, {
  // @ts-expect-error `queue.by` must be an arg
  queue: { by: "outro" },
  steps: {},
  async run() {},
});
handler(sortear, {
  // @ts-expect-error a step written for another command
  steps: { s: (s: Passo<typeof reabrir>) => s.fail("GRUPO_INEXISTENTE" as never) },
  async run() {},
});

cron({
  name: "limpar",
  schedule: "0 3 * * *",
  timezone: "America/Sao_Paulo",
  steps: { contar: async (s, n: number) => (await s.db.query({ notas: {} })).notas.length + n },
  async run(ctx) {
    const n = await ctx.steps.contar(1);
    yes<Eq<typeof n, number>>();
    // @ts-expect-error cron contexts have no command
    void ctx.command;
  },
});

const db = init({ appId: "x", adminToken: "y", schema });
db.handle(def);
db.cron(cron({ name: "c", schedule: "* * * * *", async run() {} }));
void db.startWorker({ concurrency: 1, handleSignals: false });
void db.stopWorker();
// The admin SDK is still there, typed.
void db.query({ grupos: {} }).then((r) => yes<Eq<(typeof r.grupos)[number]["titulo"], string>>());
// @ts-expect-error unknown entity
void db.query({ inexistente: {} });
