// `init` for `@instantdb/core`: the core client plus `commandStore(name, options)`.
import { init as coreInit, type InstantConfig, type InstantCoreDatabase } from "@instantdb/core";
import {
  createCommandStore,
  declOf,
  extend,
  type CommandNameOf,
  type CommandStore,
  type CommandStoreOptions,
  type SchemaWithCommandDecls,
} from "./store";

export type { CommandStore, CommandStoreOptions, CommandView, Rejection } from "./store";

type Rest<F> = F extends (first: any, ...rest: infer R) => any ? R : never;

export type InstantCoreDatabaseWithCommands<S extends SchemaWithCommandDecls, UseDates extends boolean> = InstantCoreDatabase<
  S,
  UseDates
> & {
  /** A store that sends the command and follows its state. Call `destroy()` when done. */
  commandStore<N extends CommandNameOf<S>>(name: N, o?: CommandStoreOptions<S["commands"][N]>): CommandStore<S["commands"][N]>;
};

/** `init` of `@instantdb/core` (same arguments) with `commandStore` added. */
export function init<S extends SchemaWithCommandDecls, UseDates extends boolean = false>(
  config: Omit<InstantConfig<S, UseDates>, "useDateObjects"> & { useDateObjects?: UseDates },
  ...rest: Rest<typeof coreInit>
): InstantCoreDatabaseWithCommands<S, UseDates> {
  const core = coreInit<S, UseDates>(config, ...rest);
  return extend(core, "commandStore", <N extends CommandNameOf<S>>(name: N, o: CommandStoreOptions<S["commands"][N]> = {}) =>
    createCommandStore({ core, decl: declOf(config.schema as S, name), ...o }),
  );
}
