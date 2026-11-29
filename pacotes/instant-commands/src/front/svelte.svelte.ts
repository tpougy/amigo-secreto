// Svelte 5 adapter: the `@instantdb/svelte` client plus `useCommand`. Thin on purpose: the logic lives in
// `createCommandStore` (./store.ts); this file only turns its views into runes.
import type { InstantConfig } from "@instantdb/core";
import { init as svelteInit, type InstantSvelteDatabase } from "@instantdb/svelte";
import {
  createCommandStore,
  declOf,
  extend,
  type CommandNameOf,
  type CommandStoreOptions,
  type CommandView,
  type SchemaWithCommandDecls,
} from "./store";
import type { CommandArgs } from "../define/types";

export type { CommandView, Rejection } from "./store";

/** What `useCommand` returns: call it to send; read the state from its (reactive) properties. */
export type UseCommand<D> = ((args: CommandArgs<D>) => Promise<void>) & Readonly<CommandView<D>>;

export type InstantSvelteDatabaseWithCommands<S extends SchemaWithCommandDecls, UseDates extends boolean> = InstantSvelteDatabase<
  S,
  UseDates
> & {
  /** Sends and follows a command. Call it during component initialisation (it uses `$effect` for cleanup). */
  useCommand<N extends CommandNameOf<S>>(name: N, o?: CommandStoreOptions<S["commands"][N]>): UseCommand<S["commands"][N]>;
};

const VIEW_KEYS = [
  "id", "sending", "rejected", "status", "phase", "result", "error",
  "open", "running", "done", "failed", "canSend",
] as const satisfies readonly (keyof CommandView<unknown>)[];

/** `init` of `@instantdb/svelte` (same config) with `useCommand` added. */
export function init<S extends SchemaWithCommandDecls, UseDates extends boolean = false>(
  config: Omit<InstantConfig<S, UseDates>, "useDateObjects"> & { useDateObjects?: UseDates },
): InstantSvelteDatabaseWithCommands<S, UseDates> {
  const db = svelteInit<S, UseDates>(config);

  function useCommand<N extends CommandNameOf<S>>(name: N, o: CommandStoreOptions<S["commands"][N]> = {}) {
    type D = S["commands"][N];
    const store = createCommandStore({ core: db.core, decl: declOf(config.schema as S, name), ...o });
    let view = $state.raw<CommandView<D>>(undefined as unknown as CommandView<D>);
    const unsubscribe = store.subscribe((v) => (view = v));
    $effect(() => () => {
      unsubscribe();
      store.destroy();
    });
    const send = (args: CommandArgs<D>) => store.send(args);
    for (const key of VIEW_KEYS) Object.defineProperty(send, key, { get: () => view[key], enumerable: true });
    return send as UseCommand<D>;
  }

  return extend(db, "useCommand", useCommand);
}
