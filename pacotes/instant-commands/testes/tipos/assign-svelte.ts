// Type test: `Object.assign` over the `@instantdb/svelte` client keeps its schema-derived types.
import { id } from "@instantdb/core";
import { init } from "@instantdb/svelte";
import schema from "../app/schema";

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const yes = <_T extends true>() => {};

const db = Object.assign(init({ appId: "x", schema }), { extra: () => 1 as const });

const q = db.useQuery({ grupos: {} });
type Data = NonNullable<typeof q.data>;
yes<Eq<Data["grupos"][number]["titulo"], string>>();
yes<Eq<Data["grupos"][number]["status"], string>>();
// @ts-expect-error `inexistente` is not an attribute of `grupos`
type _Bad = Data["grupos"][number]["inexistente"];

const gid = id();
void db.transact(db.tx.grupos[gid]!.update({ titulo: "a" }));
// @ts-expect-error `inexistente` is not an attribute of `grupos`
void db.transact(db.tx.grupos[gid]!.update({ inexistente: 1 }));

yes<Eq<ReturnType<typeof db.extra>, 1>>();
const um: 1 = db.extra();
void um;
