// The worker (`init` of instant-commands/admin + `handler()` + `startWorker`) against the real server
// (v2 test app), with the organizer sending through the core front.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { id as newId } from "@instantdb/admin";
import { handler, init, type HandlerDef, type Passo } from "../../../src/admin";
import { StoreTransientError, type EngineOp, type Store } from "../../../src/engine/store";
import { uniqueValue } from "../../../src/define/unique";
import { createCommandStore, type CommandView } from "../../../src/front/store";
import schema, { reabrir, sortear } from "../app/schema";
import "../app/worker-register";
import { adminIC2, clienteCoreIC2, criarUsuarioIC2, esperarAte, novoPrefixo } from "../helpers";

const prefixo = novoPrefixo("worker");
const admin = adminIC2() as any;
const grupos: string[] = [];
const comandos: string[] = [];
const usuarios: string[] = [];
const workers: { stopWorker(): Promise<void> }[] = [];

afterEach(async () => {
  for (const w of workers.splice(0)) await w.stopWorker();
}, 30_000);

afterAll(async () => {
  // Cascade removes the sorteios and participantes linked to the groups.
  if (grupos.length) await admin.transact(grupos.map((g) => admin.tx.grupos[g].delete()));
  const notas = await notasDe(comandos);
  if (notas.length) await admin.transact(notas.map((n) => admin.tx.notas[n.id].delete()));
  for (const id of usuarios) await admin.auth.deleteUser({ id });
}, 30_000);

async function usuario() {
  const u = await criarUsuarioIC2(prefixo);
  usuarios.push(u.id);
  return u;
}

type Carga = { grupoId: string; rodada: number; participantes: string[] };
type Hooks = { carregando?: () => Promise<void> };

/** The sorteio handler of the tests: each pair becomes a `notas` row with a random id. */
function sorteio(hooks: Hooks = {}) {
  async function carregar(s: Passo<typeof sortear>, grupo: string, rodada: number): Promise<Carga> {
    const { grupos } = await s.db.query({ grupos: { $: { where: { id: grupo } }, participantes: {} } });
    const g = grupos[0];
    if (!g) return s.fail("GRUPO_INEXISTENTE");
    if (g.status === "encerrado") return s.fail("GRUPO_ENCERRADO");
    await hooks.carregando?.();
    return { grupoId: g.id, rodada, participantes: g.participantes.map((p) => p.id).sort() };
  }
  function gravarPares(s: Passo<typeof sortear>, c: Carga) {
    const n = c.participantes.length;
    const pares = c.participantes.map((doador, i) => ({ doador, receptor: c.participantes[(i + 1) % n]! }));
    return s.done(
      [
        // Random ids and a random suffix: applying this twice would leave twice the rows.
        ...pares.map((p) =>
          s.db.tx.notas[newId()]!.create({ chave: `${s.command.id}:${p.doador}:${newId()}`, valor: p, criadaEm: Date.now() }),
        ),
        s.db.tx.grupos[c.grupoId]!.update({ status: "sorteado" }, { upsert: false }),
      ],
      { pares: pares.length },
    );
  }
  return handler(sortear, {
    retry: { maximumAttempts: 3, initialInterval: "200ms" },
    queue: { by: "grupo" },
    steps: { carregar, gravarPares },
    async run(ctx, { grupo, rodada }) {
      const carga = await ctx.steps.carregar(grupo, rodada);
      ctx.progress("sorteando");
      return ctx.steps.gravarPares(carga);
    },
  });
}

const reabertura = handler(reabrir, { steps: {}, async run() {} });

type Ev = { ev: string; f: Record<string, unknown> };

async function iniciar(o: { hooks?: Hooks; wrapStore?: (s: Store) => Store; reabertura?: HandlerDef } = {}) {
  const db = init({
    appId: process.env.IC2_TEST_APP_ID!,
    adminToken: process.env.IC2_TEST_ADMIN_TOKEN!,
    apiURI: process.env.INSTANT_API_URI ?? "https://instant.tpou.gy",
    schema,
  });
  db.handle(sorteio(o.hooks));
  db.handle(o.reabertura ?? reabertura);
  const logs: Ev[] = [];
  workers.push(db);
  await db.startWorker({
    lockSlot: `${prefixo}-${newId()}`,
    pollMs: 2_000,
    handleSignals: false,
    log: (ev, f) => logs.push({ ev, f }),
    ...(o.wrapStore ? { wrapStore: o.wrapStore } : {}),
  });
  return { db, logs };
}

async function criarGrupo(organizador: string | null, status = "aberto", participantes = 3): Promise<string> {
  const g = newId();
  grupos.push(g);
  const chunk = admin.tx.grupos[g].create({ titulo: `${prefixo}-grupo`, status });
  await admin.transact([
    organizador ? chunk.link({ organizador }) : chunk,
    ...Array.from({ length: participantes }, (_, i) =>
      admin.tx.participantes[newId()].create({ nome: `p${i}` }).link({ grupo: g }),
    ),
  ]);
  return g;
}

/** A pending sorteio written by the admin (the front path is covered by the first tests). */
async function criarSorteio(grupo: string, rodada = 1): Promise<string> {
  const s = newId();
  comandos.push(s);
  await admin.transact(
    admin.tx.sorteios[s]
      .create({ status: "pending", createdAt: Date.now(), attempts: 0, rodada, chave: uniqueValue(sortear, { grupo, rodada }) })
      .link({ grupo }),
  );
  return s;
}

async function notasDe(cmds: string[]): Promise<{ id: string; chave: string }[]> {
  if (!cmds.length) return [];
  const { notas } = await admin.query({ notas: { $: { limit: 5000 } } });
  return notas.filter((n: { chave: string }) => cmds.some((c) => n.chave.startsWith(`${c}:`)));
}

async function sorteioRow(s: string): Promise<Record<string, any> | undefined> {
  const { sorteios } = await admin.query({ sorteios: { $: { where: { id: s } } } });
  return sorteios[0];
}

const erros = (logs: Ev[]) => logs.filter((l) => /error|failed/.test(l.ev));

describe("worker on the server", () => {
  test("the organizer sends sortear from the front and the worker ends it done", async () => {
    const { logs } = await iniciar();
    const org = await usuario();
    const g = await criarGrupo(org.id);
    await clienteCoreIC2(org, async (core) => {
      const st = createCommandStore({ core, decl: sortear });
      let v: CommandView<typeof sortear> | null = null;
      st.subscribe((x) => (v = x));
      try {
        await st.send({ grupo: g, rodada: 1 });
        if (v!.id) comandos.push(v!.id);
        expect(v!.rejected).toBeNull();
        await esperarAte(() => v?.status === "done", 30_000);
        expect(v!.result).toEqual({ pares: 3 });
        expect(v!).toMatchObject({ done: true, failed: false, error: null, phase: null });
      } finally {
        st.destroy();
      }
    });
    const { grupos: gs } = await admin.query({ grupos: { $: { where: { id: g } } } });
    expect(gs[0].status).toBe("sorteado");
    expect(await notasDe(comandos.slice(-1))).toHaveLength(3);
    expect(comandos.length).toBeGreaterThan(0);
    expect(erros(logs)).toEqual([]);
    expect(logs.some((l) => l.ev === "ic.command.done")).toBe(true);
  }, 90_000);

  test("fail(code) reaches the front with the declared message, and the released key lets the round be sent again", async () => {
    await iniciar();
    const org = await usuario();
    const g = await criarGrupo(org.id, "encerrado");
    await clienteCoreIC2(org, async (core) => {
      const st = createCommandStore({ core, decl: sortear });
      let v: CommandView<typeof sortear> | null = null;
      st.subscribe((x) => (v = x));
      try {
        await st.send({ grupo: g, rodada: 1 });
        await esperarAte(() => v?.status === "failed", 30_000);
        const primeiro = v!.id!;
        comandos.push(primeiro);
        expect(v!.error).toEqual({ code: "GRUPO_ENCERRADO", message: "O grupo está encerrado." });

        await admin.transact(admin.tx.grupos[g].update({ status: "aberto" }));
        await st.send({ grupo: g, rodada: 1 });
        expect(v!.rejected).toBeNull();
        await esperarAte(() => v?.status === "done" && v.id !== primeiro, 30_000);
        comandos.push(v!.id!);
        expect(v!.result).toEqual({ pares: 3 });
      } finally {
        st.destroy();
      }
    });
  }, 90_000);

  test("a lost response to the done transaction still ends done with the pairs written once", async () => {
    let perdida = 0;
    const { logs } = await iniciar({
      wrapStore: (inner) =>
        new Proxy(inner, {
          get(t, k, r) {
            if (k !== "transact") return Reflect.get(t, k, r);
            return async (ops: EngineOp[]) => {
              await t.transact(ops);
              const fim = ops.some((op) => op.op === "createStep" && op.row.name === "$end" && op.row.outcome?.status === "done");
              if (fim && perdida++ === 0) throw new StoreTransientError("response lost (test)");
            };
          },
        }),
    });
    const g = await criarGrupo(null);
    const s = await criarSorteio(g);
    await esperarAte(async () => (await sorteioRow(s))?.status === "done", 30_000);
    expect(perdida).toBe(1);
    const row = await sorteioRow(s);
    expect(row!.result).toEqual({ pares: 3 });
    expect(await notasDe([s])).toHaveLength(3);
    const fins = await admin.query({ icSteps: { $: { where: { owner: `sorteios:${s}`, name: "$end" } } } });
    expect(fins.icSteps).toHaveLength(1);
    expect(erros(logs)).toEqual([]);
  }, 90_000);

  test("deleting the group during a slow step drops the command without recreating it", async () => {
    let entrou!: () => void;
    const dentro = new Promise<void>((r) => (entrou = r));
    let soltar!: () => void;
    const solto = new Promise<void>((r) => (soltar = r));
    const { logs } = await iniciar({
      hooks: {
        carregando: async () => {
          entrou();
          await solto;
        },
      },
    });
    const g = await criarGrupo(null);
    const s = await criarSorteio(g);
    await dentro;
    await admin.transact(admin.tx.grupos[g].delete());
    soltar();
    await esperarAte(() => logs.some((l) => l.ev === "ic.command.gone" && l.f.command === s), 30_000);
    // Give a late write the chance to (wrongly) recreate the row.
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await sorteioRow(s)).toBeUndefined();
    expect(await notasDe([s])).toEqual([]);
    expect(erros(logs)).toEqual([]);
  }, 90_000);

  test("ctx.schedule.after to a command with unique writes a row the server accepts", async () => {
    const { logs } = await iniciar({
      reabertura: handler(reabrir, {
        steps: {},
        async run(ctx, { grupo }) {
          return ctx.done([ctx.schedule.after("1h", sortear, { grupo, rodada: 7 }, { key: "sorteio" })], null);
        },
      }),
    });
    const g = await criarGrupo(null);
    const r = newId();
    await admin.transact(admin.tx.reaberturas[r].create({ status: "pending", createdAt: Date.now(), attempts: 0 }).link({ grupo: g }));
    await esperarAte(async () => {
      const { reaberturas } = await admin.query({ reaberturas: { $: { where: { id: r } } } });
      return reaberturas[0]?.status === "done";
    }, 30_000);
    const { sorteios } = await admin.query({ sorteios: { $: { where: { "grupo.id": g } } } });
    expect(sorteios).toHaveLength(1);
    expect(sorteios[0]).toMatchObject({ status: "scheduled", rodada: 7, chave: `${g}:7` });
    expect(erros(logs)).toEqual([]);
  }, 90_000);

  test("startWorker refuses to start without a handler for every command", async () => {
    const db = init({ appId: process.env.IC2_TEST_APP_ID!, adminToken: process.env.IC2_TEST_ADMIN_TOKEN!, schema });
    db.handle(sorteio());
    await expect(db.startWorker({ handleSignals: false })).rejects.toThrow(
      new Error("instant-commands: no handler for command(s): reabrir"),
    );
  });
});
