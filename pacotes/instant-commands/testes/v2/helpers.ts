// Helpers for the v2 integration tests. They ALWAYS use the dedicated v2 test app
// (`instant-commands-teste-v2`), configured via IC2_TEST_APP_ID / IC2_TEST_ADMIN_TOKEN.
import { init, type InstantAdminDatabase } from "@instantdb/admin";
import schema, { type TestSchemaV2 } from "./app/schema";

function require_(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env var ${name} (see .env.example)`);
  return v;
}

/** Admin client for the v2 test app, typed with the v2 test schema. */
export function adminIC2(): InstantAdminDatabase<TestSchemaV2> {
  return init({
    appId: require_("IC2_TEST_APP_ID"),
    adminToken: require_("IC2_TEST_ADMIN_TOKEN"),
    apiURI: process.env.INSTANT_API_URI ?? "https://instant.tpou.gy",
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
