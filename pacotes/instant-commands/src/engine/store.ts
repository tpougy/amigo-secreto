export type CommandStatus = "pending" | "scheduled" | "running" | "done" | "failed" | "cancelled";

export type CommandRow = {
  id: string;
  entity: string;
  status: CommandStatus;
  createdAt: number;
  runAt?: number | null;
  availableAt?: number | null;
  attempts: number;
  version?: string | null;
  deadlineAt?: number | null;
  cancelRequested?: boolean | null;
  phase?: string | null;
  /** Arg values (links as ids). */
  args: Record<string, unknown>;
  uniqueValue?: string | null;
};

export type StepRow = {
  /** Deterministic step id (`stepId`). A backend may store the row under another entity id. */
  id: string;
  /** Atomic "exactly once" fence (unique): `stepKey(runKey, name)`. */
  key: string;
  runKey: string;
  owner: string;
  name: string;
  output: unknown;
  createdAt: number;
  outcome?: { status: "done" | "failed" | "cancelled"; result?: unknown; errorCode?: string };
};

export type ScheduleRow = {
  name: string;
  schedule: string;
  timezone: string | null;
  nextRunAt: number;
  lastRunAt: number | null;
};

export type CronRunRow = {
  id: string;
  /** Unique; equals `id`. */
  key: string;
  name: string;
  scheduledFor: number;
  status: "pending" | "running" | "done" | "failed";
  availableAt: number;
  attempts: number;
  errorCode: string | null;
  createdAt: number;
  finishedAt: number | null;
};

export type EngineOp =
  /**
   * Refused with StoreExistsError (same id) or StoreUniqueError (same key, including two
   * concurrent creates): both mean "already applied" when `getStep(key)` finds the row.
   */
  | { op: "createStep"; row: StepRow }
  /** Always upsert:false: refused when the command does not exist. */
  | { op: "updateCommand"; entity: string; id: string; data: Partial<CommandRow> & Record<string, unknown> }
  | { op: "createCommand"; entity: string; id: string; data: Record<string, unknown> }
  /** icRuns create: refused (StoreExistsError/StoreUniqueError) when the run exists; the cron dedupe fence. */
  | { op: "createCronRun"; row: CronRunRow }
  /** icRuns update, always upsert:false: refused when the run does not exist. */
  | { op: "updateCronRun"; id: string; data: Partial<CronRunRow> }
  /** Opaque Instant chunk; the engine never looks inside. */
  | { op: "business"; chunk: unknown };

/** "Creating entities that exist" */
export class StoreExistsError extends Error {}
/** "Updating entities that don't exist" */
export class StoreMissingError extends Error {}
/** record-not-unique */
export class StoreUniqueError extends Error {}
/** Any other 4xx (permission, validation). */
export class StoreRejectedError extends Error {}
/** Network, timeout, 5xx, 408, 429. */
export class StoreTransientError extends Error {}

export interface Store {
  /** Atomic: all ops or none. Throws only the Store*Error classes. */
  transact(ops: EngineOp[]): Promise<void>;
  loadCommand(entity: string, id: string): Promise<CommandRow | null>;
  listByStatus(entity: string, status: CommandStatus[], limit: number): Promise<CommandRow[]>;
  /** scheduled|running rows with (runAt ?? availableAt) <= until, ascending. */
  listDue(entity: string, until: number, limit: number): Promise<CommandRow[]>;
  listSteps(runKey: string): Promise<StepRow[]>;
  /** By the step's unique `key`. */
  getStep(key: string): Promise<StepRow | null>;
  subscribePending(entity: string, onChange: (rows: CommandRow[]) => void): () => void;
  getSchedule(name: string): Promise<ScheduleRow | null>;
  putSchedule(row: ScheduleRow): Promise<void>;
  loadCronRun(id: string): Promise<CronRunRow | null>;
  listDueCronRuns(until: number, limit: number): Promise<CronRunRow[]>;
  /** Create with unique slot; false when the slot is taken. */
  tryCreateLock(slot: string, now: number): Promise<boolean>;
  heartbeatLock(slot: string, now: number): Promise<void>;
  readLock(slot: string): Promise<{ heartbeatAt: number } | null>;
  releaseLock(slot: string): Promise<void>;
  now(): number;
}
