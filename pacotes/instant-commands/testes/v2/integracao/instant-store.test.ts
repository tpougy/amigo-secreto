// Store contract against the real server (v2 test app). Only this suite uses the
// `pedidos` and engine entities in that app, so leftovers of a crashed run are purged first;
// each test then deletes only what its own harness created.
import { beforeAll, describe, expect, test } from "bun:test";
import { id as newId } from "@instantdb/admin";
import { InstantStore, scheduleId } from "../../../src/engine/instant-store";
import { StoreUniqueError, type CommandRow } from "../../../src/engine/store";
import { describeStoreContract } from "../../../src/engine/store-contract";
import { adminIC2, novoPrefixo } from "../helpers";

const prefixo = novoPrefixo("store");
const db = adminIC2() as any;
const ENGINE_FIELDS = ["status", "createdAt", "runAt", "availableAt", "attempts", "version", "deadlineAt", "cancelRequested", "phase"] as const;

async function purge(entity: string): Promise<void> {
  const r = await db.query({ [entity]: { $: { limit: 2000 } } });
  const ids: string[] = r[entity].map((x: { id: string }) => x.id);
  for (let i = 0; i < ids.length; i += 200) {
    await db.transact(ids.slice(i, i + 200).map((x) => db.tx[entity][x].delete()));
  }
}

beforeAll(async () => {
  for (const e of ["pedidos", "icRuns", "icWorker", "icSchedules", "icSteps"]) await purge(e);
}, 60_000);

describeStoreContract(
  "InstantStore",
  async () => {
    const started = Date.now();
    const ids: string[] = [];
    const tags: string[] = [];
    const groups: string[] = [];
    const store = new InstantStore(db, { entities: ["pedidos"], uniqueAttrs: { pedidos: "chave" } });
    const tagOf = (tag: string) => `${prefixo}-${tag}-${started}`;
    return {
      store,
      entity: "pedidos",
      uniqueAttr: "chave",
      async seed(row: CommandRow) {
        const attrs: Record<string, unknown> = {};
        for (const k of ENGINE_FIELDS) if (row[k] != null) attrs[k] = row[k];
        if (row.uniqueValue != null) attrs.chave = row.uniqueValue;
        const { grupo, ...rest } = row.args as Record<string, unknown>;
        Object.assign(attrs, rest);
        let chunk = db.tx[row.entity][row.id].create(attrs);
        if (grupo) chunk = chunk.link({ grupo });
        await db.transact(chunk);
      },
      async remove(entity, id) {
        await db.transact(db.tx[entity][id].delete());
      },
      async cleanup() {
        const ops: unknown[] = [];
        for (const x of ids) ops.push(db.tx.pedidos[x].delete(), db.tx.icRuns[x].delete(), db.tx.icSchedules[scheduleId(x)].delete());
        if (ids.length) {
          // Lock rows live under random ids (found by slot); steps by runKey (store cases)
          // or owner (executor cases, `pedidos:<id>`).
          const owners = ids.map((x) => `pedidos:${x}`);
          const w = await db.query({ icWorker: { $: { where: { slot: { $in: ids } } } } });
          for (const l of w.icWorker) ops.push(db.tx.icWorker[l.id].delete());
          const byRun = await db.query({ icSteps: { $: { where: { runKey: { $in: ids } } } } });
          const byOwner = await db.query({ icSteps: { $: { where: { owner: { $in: owners } } } } });
          for (const s of [...byRun.icSteps, ...byOwner.icSteps]) ops.push(db.tx.icSteps[s.id].delete());
        }
        for (const g of groups) ops.push(db.tx.grupos[g].delete());
        for (const tag of tags) {
          const r = await db.query({ grupos: { $: { where: { titulo: tagOf(tag) } } } });
          for (const g of r.grupos) ops.push(db.tx.grupos[g.id].delete());
        }
        for (let i = 0; i < ops.length; i += 200) await db.transact(ops.slice(i, i + 200));
      },
      id() {
        const x = newId();
        ids.push(x);
        return x;
      },
      async newGroup() {
        const g = newId();
        groups.push(g);
        await db.transact(db.tx.grupos[g].create({ titulo: `${prefixo}-grupo`, status: "aberto" }));
        return g;
      },
      chunk(tag) {
        if (!tags.includes(tag)) tags.push(tag);
        return db.tx.grupos[newId()].create({ titulo: tagOf(tag), status: "aberto" });
      },
      async applied(tag) {
        const r = await db.query({ grupos: { $: { where: { titulo: tagOf(tag) } } } });
        return r.grupos.length;
      },
      missingChunk: () => db.tx.grupos[newId()].update({ titulo: `${prefixo}-ghost` }, { upsert: false }),
      waitMs: 10_000,
    };
  },
  15_000,
);

// R10, InstantStore only: instantdb-rust refuses one of two concurrent inserts of the same
// new triple with a bogus record-not-unique; the store must resend, never surface Unique.
describe("InstantStore: concurrent writes of the same new value (R10)", () => {
  test("two concurrent updateCommand writes of the same value to a missing attribute both succeed", async () => {
    const store = new InstantStore(db, { entities: ["pedidos"], uniqueAttrs: { pedidos: "chave" } });
    const ids: string[] = [];
    try {
      for (let i = 0; i < 20; i++) {
        const x = newId();
        ids.push(x);
        await db.transact(db.tx.pedidos[x].create({ status: "pending", createdAt: Date.now(), attempts: 0 }));
        const v = Date.now() + i;
        const write = () =>
          store.transact([{ op: "updateCommand", entity: "pedidos", id: x, data: { status: "running", deadlineAt: v, finishedAt: v } }]);
        const res = await Promise.allSettled([write(), write()]);
        for (const r of res) {
          if (r.status === "rejected") expect(r.reason).not.toBeInstanceOf(StoreUniqueError);
        }
        expect(res.every((r) => r.status === "fulfilled")).toBe(true);
        expect((await store.loadCommand("pedidos", x))!.deadlineAt).toBe(v);
      }
    } finally {
      await db.transact(ids.map((x) => db.tx.pedidos[x].delete()));
    }
  }, 60_000);
});
