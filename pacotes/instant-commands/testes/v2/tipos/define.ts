// Type test: `schema.commands.*` exposes each command's args and error codes; the schema keeps the
// generated entities/links typed.
import { id } from "@instantdb/core";
import { init } from "@instantdb/svelte";
import type { CommandArgs, CommandErrorCode, CommandResult, DeclaredErrorCode } from "../../../src/index";
import schema from "../app/schema";

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const yes = <_T extends true>() => {};

type Sortear = typeof schema.commands.sortear;
yes<Eq<CommandArgs<Sortear>, { grupo: string; rodada: number }>>();
yes<Eq<DeclaredErrorCode<Sortear>, "GRUPO_INEXISTENTE" | "RODADA_INVALIDA" | "GRUPO_ENCERRADO">>();
yes<Eq<CommandErrorCode<Sortear>, "GRUPO_INEXISTENTE" | "RODADA_INVALIDA" | "GRUPO_ENCERRADO" | "UNEXPECTED" | "EXPIRED" | "CANCELLED">>();
yes<Eq<CommandResult<Sortear>, { pares: number }>>();
yes<Eq<Sortear["entity"], "sorteios">>();

type Reabrir = typeof schema.commands.reabrir;
yes<Eq<CommandArgs<Reabrir>, { grupo: string }>>();
yes<Eq<DeclaredErrorCode<Reabrir>, never>>();
yes<Eq<CommandResult<Reabrir>, null>>();

// @ts-expect-error not a declared command
void schema.commands.inexistente;

const db = init({ appId: "x", schema });
const q = db.useQuery({ sorteios: { grupo: {} }, grupos: { sorteios: {} }, icSteps: {} });
type Data = NonNullable<typeof q.data>;
type S = Data["sorteios"][number];
yes<Eq<S["chave"], string>>();
yes<Eq<S["rodada"], number>>();
yes<Eq<S["status"], "pending" | "scheduled" | "running" | "done" | "failed" | "cancelled">>();
yes<Eq<S["result"], { pares: number } | undefined>>();
yes<Eq<S["attempts"], number>>();
yes<Eq<Data["icSteps"][number]["runKey"], string>>();
yes<Eq<Data["grupos"][number]["titulo"], string>>();
// @ts-expect-error `inexistente` is not an attribute of `sorteios`
type _Bad = S["inexistente"];
void db.transact(db.tx.sorteios[id()]!.create({ status: "pending", createdAt: 1, attempts: 0, rodada: 1, chave: "g:1" }));
