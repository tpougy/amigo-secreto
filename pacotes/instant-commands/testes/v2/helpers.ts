// Helpers for the v2 integration tests. They ALWAYS use the dedicated v2 test app
// (`instant-commands-teste-v2`), configured via IC2_TEST_APP_ID / IC2_TEST_ADMIN_TOKEN.
import { init, type InstantAdminDatabase } from "@instantdb/admin";
import { init as initCore, type InstantCoreDatabase } from "@instantdb/core";
import schema, { type TestSchemaV2 } from "./app/schema";

function require_(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env var ${name} (see .env.example)`);
  return v;
}

function apiURI(): string {
  return process.env.INSTANT_API_URI ?? "https://instant.tpou.gy";
}

/** Admin client for the v2 test app, typed with the v2 test schema. */
export function adminIC2(): InstantAdminDatabase<TestSchemaV2> {
  return init({
    appId: require_("IC2_TEST_APP_ID"),
    adminToken: require_("IC2_TEST_ADMIN_TOKEN"),
    apiURI: apiURI(),
    schema,
  });
}

/** Unique prefix per test run, to isolate each file's data in the shared test app. */
export function novoPrefixo(nome: string): string {
  return `t${Date.now().toString(36)}-${nome}`;
}

/** A fresh user and an admin-derived client acting as them (`asUser`). One per test: the rate limit is per user. */
export async function criarUsuarioIC2(
  prefixo: string,
): Promise<{ id: string; email: string; db: InstantAdminDatabase<TestSchemaV2> }> {
  const email = `${prefixo}-${crypto.randomUUID()}@teste.ic`;
  const admin = adminIC2();
  await admin.auth.createToken({ email });
  const u = await admin.auth.getUser({ email });
  if (!u) throw new Error("test user was not created");
  return { id: u.id, email, db: admin.asUser({ email }) };
}

/** Polls `cond` every 100 ms until it holds; throws after `prazoMs`. */
export async function esperarAte(cond: () => boolean | Promise<boolean>, prazoMs = 10_000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < prazoMs) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`condition did not become true within ${prazoMs} ms`);
}

/**
 * Runs `fn` with the browser SDK (`@instantdb/core`) signed in as `usuario`, once its connection is
 * `authenticated`. Outside a browser the core only connects if it finds a `window`, so this fakes one, with
 * in-memory storage and an always-online network; everything is undone at the end.
 */
export async function clienteCoreIC2<T>(
  usuario: { email: string },
  fn: (db: InstantCoreDatabase<TestSchemaV2>) => Promise<T>,
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const tinhaWindow = "window" in g;
  if (!tinhaWindow) g.window = globalThis;
  class Memoria {
    m = new Map<string, unknown>();
    constructor(_appId: string, _dbName: string) {}
    async getItem(k: string) {
      return this.m.get(k) ?? null;
    }
    async setItem(k: string, v: unknown) {
      this.m.set(k, v);
    }
    async getAllKeys() {
      return [...this.m.keys()];
    }
    async multiSet(kv: [string, unknown][]) {
      for (const [k, v] of kv) this.m.set(k, v);
    }
    async removeItem(k: string) {
      this.m.delete(k);
    }
  }
  const SempreOnline = { getIsOnline: async () => true, listen: () => () => {} };
  const api = apiURI();
  const db = initCore(
    {
      appId: require_("IC2_TEST_APP_ID"),
      apiURI: api,
      websocketURI: `${api.replace(/^http/, "ws")}/runtime/session`,
      schema,
    },
    Memoria as any,
    SempreOnline as any,
  );
  try {
    const token = await adminIC2().auth.createToken({ email: usuario.email });
    await db.auth.signInWithToken(token);
    await esperarAte(async () => (await db.getAuth())?.email === usuario.email);
    await esperarAte(() => (db._reactor as unknown as { status: string }).status === "authenticated");
    return await fn(db);
  } finally {
    db.shutdown();
    if (!tinhaWindow) delete g.window;
  }
}
