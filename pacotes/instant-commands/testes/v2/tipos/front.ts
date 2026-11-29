// Type test: `init` of instant-commands/svelte keeps the SDK types and adds a typed `useCommand`.
import { id } from "@instantdb/core";
import { init } from "../../../src/front/svelte.svelte";
import { init as initCore } from "../../../src/front/core";
import type { Rejection } from "../../../src/front/store";
import schema from "../app/schema";

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const yes = <_T extends true>() => {};

const db = init({ appId: "x", schema });

// useCommand: typed args, result and error codes.
const sortear = db.useCommand("sortear", { latest: { grupo: "g" } });
void sortear({ grupo: "g", rodada: 1 });
// @ts-expect-error `grupo` is required
void sortear({ rodada: "x" });
// @ts-expect-error `rodada` is a number
void sortear({ grupo: "g", rodada: "x" });
// @ts-expect-error unknown command
db.useCommand("inexistente");
// @ts-expect-error `latest` takes args of the command
db.useCommand("sortear", { latest: { outro: "g" } });

yes<Eq<ReturnType<typeof sortear>, Promise<void>>>();
yes<Eq<NonNullable<typeof sortear.result>["pares"], number>>();
yes<
  Eq<
    NonNullable<typeof sortear.error>["code"],
    "GRUPO_INEXISTENTE" | "RODADA_INVALIDA" | "GRUPO_ENCERRADO" | "UNEXPECTED" | "EXPIRED" | "CANCELLED"
  >
>();
yes<Eq<typeof sortear.rejected, Rejection | null>>();
yes<Eq<typeof sortear.canSend, boolean>>();
yes<Eq<typeof sortear.id, string | null>>();

const reabrir = db.useCommand("reabrir");
yes<Eq<Parameters<typeof reabrir>[0], { grupo: string }>>();
yes<Eq<typeof reabrir.result, null>>();

// The SDK types are intact.
const q = db.useQuery({ grupos: {} });
type Data = NonNullable<typeof q.data>;
yes<Eq<Data["grupos"][number]["titulo"], string>>();
// @ts-expect-error `inexistente` is not an attribute of `grupos`
type _Bad = Data["grupos"][number]["inexistente"];
const gid = id();
void db.transact(db.tx.grupos[gid]!.update({ titulo: "a" }));
// @ts-expect-error `inexistente` is not an attribute of `grupos`
void db.transact(db.tx.grupos[gid]!.update({ inexistente: 1 }));

// Core: `commandStore` over `@instantdb/core`, SDK types intact too.
const core = initCore({ appId: "x", schema });
const store = core.commandStore("sortear");
void store.send({ grupo: "g", rodada: 1 });
// @ts-expect-error `rodada` is a number
void store.send({ grupo: "g", rodada: "x" });
store.subscribe((v) => {
  yes<Eq<NonNullable<typeof v.result>["pares"], number>>();
});
core.subscribeQuery({ grupos: {} }, (r) => {
  if (r.data) yes<Eq<(typeof r.data.grupos)[number]["titulo"], string>>();
});
