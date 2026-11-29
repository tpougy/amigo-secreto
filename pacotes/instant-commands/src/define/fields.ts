// Attributes generated for each command entity and for the engine's own entities.
import { i, type DataAttrDef } from "@instantdb/core";

export const COMMAND_STATUS_V2 = ["pending", "scheduled", "running", "done", "failed", "cancelled"] as const;

/** Attributes every command entity gets (the command row is also the engine's run row). */
export function standardAttrsV2() {
  return {
    status: i.string<(typeof COMMAND_STATUS_V2)[number]>().indexed(),
    // i.date(), like production's v1 (R13): the v2 push stays additions-only. The engine and the
    // client write epoch ms numbers (as v1 did); readers normalize to epoch ms.
    createdAt: i.date().indexed(),
    attempts: i.number(),
    availableAt: i.number().indexed().optional(),
    runAt: i.number().indexed().optional(),
    phase: i.string().optional(),
    result: i.json().optional(),
    errorCode: i.string().optional(),
    error: i.string().optional(),
    finishedAt: i.date().optional(),
    version: i.string().optional(),
    deadlineAt: i.number().optional(),
    cancelRequested: i.boolean().optional(),
  } satisfies Record<string, DataAttrDef<any, any, any, any>>;
}

export const STANDARD_ATTRS_V2 = Object.keys(standardAttrsV2()) as (keyof ReturnType<typeof standardAttrsV2>)[];

/** Standard attrs the client must leave null on `create` (status/createdAt/attempts are set; attempts is 0). */
export const CLIENT_NULL_ATTRS = [
  "availableAt", "runAt", "version", "deadlineAt", "cancelRequested",
  "finishedAt", "phase", "result", "error", "errorCode",
] as const;

/** Names an arg or the unique attr may not use. */
export const RESERVED_ARG_NAMES: readonly string[] = [...STANDARD_ATTRS_V2, "id"];

/** The engine's entities, exactly as `InstantStore` reads them. */
export function engineEntities() {
  return {
    icSteps: i.entity({
      // Atomic "exactly once" fence: `${runKey}:${name}`.
      key: i.string().unique(),
      runKey: i.string().indexed(),
      owner: i.string(),
      name: i.string(),
      // Optional: a step/`$end` output may be null, and the server refuses null on a required attr.
      output: i.json().optional(),
      outcome: i.json().optional(),
      createdAt: i.number().indexed(),
    }),
    icRuns: i.entity({
      // Atomic dedupe fence: the run id.
      key: i.string().unique(),
      name: i.string(),
      scheduledFor: i.number(),
      status: i.string().indexed(),
      availableAt: i.number().indexed(),
      attempts: i.number(),
      errorCode: i.string().optional(),
      createdAt: i.number(),
      finishedAt: i.number().optional(),
    }),
    icSchedules: i.entity({
      name: i.string().unique().indexed(),
      schedule: i.string(),
      timezone: i.string().optional(),
      nextRunAt: i.number(),
      lastRunAt: i.number().optional(),
    }),
    icWorker: i.entity({
      slot: i.string().unique().indexed(),
      heartbeatAt: i.number(),
    }),
  };
}

export const ENGINE_ENTITIES = ["icSteps", "icRuns", "icSchedules", "icWorker"] as const;
