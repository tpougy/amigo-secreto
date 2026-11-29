// Svelte 5 adapter: the `@instantdb/svelte` client plus `useCommand`. Thin on purpose: the logic lives in
// `createCommandStore` (./store.ts); this file only turns its views into runes.
import type { InstantConfig } from "@instantdb/core";
import { init as svelteInit, type InstantSvelteDatabase } from "@instantdb/svelte";
import { untrack } from "svelte";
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

type Scope<D> = Partial<CommandArgs<D>> | null | undefined;

export type UseCommandOptions<D> = Omit<CommandStoreOptions<D>, "latest"> & {
  /**
   * Follow the newest command of this scope. Pass a getter (`() => ({ grupo: grupo?.id })`) to re-target
   * when the values change (e.g. an id that loads later, or a page reused for another group); a plain
   * object is read once.
   */
  latest?: Partial<CommandArgs<D>> | (() => Scope<D>);
};

export type InstantSvelteDatabaseWithCommands<S extends SchemaWithCommandDecls, UseDates extends boolean> = InstantSvelteDatabase<
  S,
  UseDates
> & {
  /**
   * Sends and follows a command. Call it during component initialisation. Subscriptions open in `$effect`,
   * so during SSR nothing is subscribed (the view stays empty).
   */
  useCommand<N extends CommandNameOf<S>>(name: N, o?: UseCommandOptions<S["commands"][N]>): UseCommand<S["commands"][N]>;
};

const VIEW_KEYS = [
  "id", "sending", "rejected", "status", "phase", "result", "error",
  "open", "running", "done", "failed", "canSend",
] as const satisfies readonly (keyof CommandView<unknown>)[];

/** Same values (the store emits fresh objects; skipping equal ones avoids needless re-renders). */
function sameView(a: CommandView<any>, b: CommandView<any>): boolean {
  return VIEW_KEYS.every((k) =>
    k === "error" ? a.error?.code === b.error?.code && a.error?.message === b.error?.message : a[k] === b[k],
  );
}

/** `init` of `@instantdb/svelte` (same config) with `useCommand` added. */
export function init<S extends SchemaWithCommandDecls, UseDates extends boolean = false>(
  config: Omit<InstantConfig<S, UseDates>, "useDateObjects"> & { useDateObjects?: UseDates },
): InstantSvelteDatabaseWithCommands<S, UseDates> {
  const db = svelteInit<S, UseDates>(config);

  function useCommand<N extends CommandNameOf<S>>(name: N, o: UseCommandOptions<S["commands"][N]> = {}) {
    type D = S["commands"][N];
    const { latest, ...rest } = o;
    // Created without a subscription (`latest: null` only selects the mode); the effects below open them.
    const store = createCommandStore({
      core: db.core,
      decl: declOf(config.schema as S, name),
      ...rest,
      ...(latest !== undefined ? { latest: null } : {}),
    });
    let view = $state.raw<CommandView<D>>(store.current());
    // Listeners read `view`; `untrack` keeps the effects from depending on it (they would tear down on change).
    $effect(() => {
      const unsubscribe = untrack(() =>
        store.subscribe((v) => {
          if (!sameView(view, v)) view = v;
        }),
      );
      return () => {
        unsubscribe();
        store.destroy();
      };
    });
    if (latest !== undefined) {
      // Re-runs when the getter's reactive values change; `setLatest` ignores an unchanged scope.
      $effect(() => {
        const scope = typeof latest === "function" ? latest() : latest;
        untrack(() => store.setLatest(scope));
      });
    }
    const send = (args: CommandArgs<D>) => store.send(args);
    for (const key of VIEW_KEYS) Object.defineProperty(send, key, { get: () => view[key], enumerable: true });
    return send as UseCommand<D>;
  }

  return extend(db, "useCommand", useCommand);
}
