import {
  StoreExistsError,
  StoreMissingError,
  StoreRejectedError,
  StoreTransientError,
  StoreUniqueError,
  type CommandRow,
  type CommandStatus,
  type CronRunRow,
  type EngineOp,
  type ScheduleRow,
  type Store,
  type StepRow,
} from "./store";

export type Fault =
  | { kind: "loseResponse"; when: (ops: EngineOp[]) => boolean }
  | { kind: "transient"; times: number; on?: "transact" | "read" }
  | { kind: "rejectBusiness"; when: (chunk: unknown) => boolean; as: "missing" | "rejected" | "unique" | "exists" };

type Sub = { entity: string; fn: (rows: CommandRow[]) => void; last: string };

/** Row fields the engine owns; any other key of a created command is an arg (like the server's attrs/links). */
const ROW_KEYS = new Set([
  "id",
  "entity",
  "status",
  "createdAt",
  "runAt",
  "availableAt",
  "attempts",
  "version",
  "deadlineAt",
  "cancelRequested",
  "phase",
  "args",
  "uniqueValue",
  "result",
  "errorCode",
  "error",
  "finishedAt",
]);

/** In-memory Store reproducing the server's all-or-nothing refusal semantics. */
export class MemoryStore implements Store {
  businessLog: unknown[] = [];
  commands = new Map<string, CommandRow>();
  steps = new Map<string, StepRow>();
  schedules = new Map<string, ScheduleRow>();
  cronRuns = new Map<string, CronRunRow>();
  locks = new Map<string, { heartbeatAt: number }>();
  private faults: Fault[] = [];
  private subs = new Set<Sub>();
  private clock: () => number;
  private uniqueAttrs: Record<string, string | undefined>;

  /** `uniqueAttrs[entity]`: writing that key sets `uniqueValue`, as the server's unique attr does. */
  constructor(opts?: { now?: () => number; uniqueAttrs?: Record<string, string | undefined> }) {
    this.clock = opts?.now ?? Date.now;
    this.uniqueAttrs = opts?.uniqueAttrs ?? {};
  }

  private withUniqueAttr(entity: string, data: Record<string, unknown>, row: CommandRow): CommandRow {
    const attr = this.uniqueAttrs[entity];
    if (attr && Object.hasOwn(data, attr)) row.uniqueValue = data[attr] as string | null;
    return row;
  }

  now(): number {
    return this.clock();
  }

  inject(fault: Fault): void {
    this.faults.push(fault);
  }

  seedCommand(row: CommandRow): void {
    this.commands.set(`${row.entity}:${row.id}`, structuredClone(row));
    this.notify();
  }

  seedCronRun(row: CronRunRow): void {
    this.cronRuns.set(row.id, { ...row });
  }

  deleteCommand(entity: string, id: string): void {
    this.commands.delete(`${entity}:${id}`);
    this.notify();
  }

  private consumeTransient(on: "transact" | "read"): void {
    for (const f of this.faults) {
      if (f.kind === "transient" && (f.on ?? "transact") === on && f.times > 0) {
        f.times--;
        throw new StoreTransientError("injected transient fault");
      }
    }
  }

  async transact(ops: EngineOp[]): Promise<void> {
    this.consumeTransient("transact");
    for (const f of this.faults) {
      if (f.kind !== "rejectBusiness") continue;
      for (const op of ops) {
        if (op.op === "business" && f.when(op.chunk)) {
          if (f.as === "missing") throw new StoreMissingError("injected: updating entities that don't exist");
          if (f.as === "unique") throw new StoreUniqueError("injected: record-not-unique");
          if (f.as === "exists") throw new StoreExistsError("injected: creating entities that exist");
          throw new StoreRejectedError("injected rejection");
        }
      }
    }
    const lose = this.faults.some((f) => f.kind === "loseResponse" && f.when(ops));

    // Stage on copies so any refusal leaves the store untouched.
    const commands = new Map(this.commands);
    const steps = new Map(this.steps);
    const cronRuns = new Map(this.cronRuns);
    const business: unknown[] = [];
    for (const op of ops) {
      if (op.op === "createStep") {
        if (steps.has(op.row.id)) throw new StoreExistsError("Creating entities that exist");
        for (const s of steps.values()) if (s.key === op.row.key) throw new StoreUniqueError("record-not-unique");
        steps.set(op.row.id, structuredClone(op.row));
      } else if (op.op === "updateCommand") {
        const key = `${op.entity}:${op.id}`;
        const cur = commands.get(key);
        if (!cur) throw new StoreMissingError("Updating entities that don't exist");
        const next = this.withUniqueAttr(op.entity, op.data, { ...cur, ...structuredClone(op.data) } as CommandRow);
        this.checkUnique(commands, key, next);
        commands.set(key, next);
      } else if (op.op === "createCommand") {
        const key = `${op.entity}:${op.id}`;
        if (commands.has(key)) throw new StoreExistsError("Creating entities that exist");
        const data = structuredClone(op.data);
        const attr = this.uniqueAttrs[op.entity];
        const args: Record<string, unknown> = { ...((data.args as Record<string, unknown>) ?? {}) };
        for (const [k, v] of Object.entries(data)) if (!ROW_KEYS.has(k) && k !== attr) args[k] = v;
        const created = this.withUniqueAttr(op.entity, data, {
          status: "scheduled",
          createdAt: this.now(),
          attempts: 0,
          ...data,
          args,
          id: op.id,
          entity: op.entity,
        } as CommandRow);
        this.checkUnique(commands, key, created);
        commands.set(key, created);
      } else if (op.op === "createCronRun") {
        if (cronRuns.has(op.row.id)) throw new StoreExistsError("Creating entities that exist");
        for (const r of cronRuns.values()) if (r.key === op.row.key) throw new StoreUniqueError("record-not-unique");
        cronRuns.set(op.row.id, { ...op.row });
      } else if (op.op === "updateCronRun") {
        const cur = cronRuns.get(op.id);
        if (!cur) throw new StoreMissingError("Updating entities that don't exist");
        cronRuns.set(op.id, { ...cur, ...structuredClone(op.data), id: op.id });
      } else {
        business.push(op.chunk);
      }
    }
    this.commands = commands;
    this.steps = steps;
    this.cronRuns = cronRuns;
    this.businessLog.push(...business);
    this.notify();
    if (lose) throw new StoreTransientError("injected: response lost after apply");
  }

  private checkUnique(commands: Map<string, CommandRow>, key: string, row: CommandRow): void {
    if (row.uniqueValue == null) return;
    for (const [k, r] of commands) {
      if (k !== key && r.entity === row.entity && r.uniqueValue === row.uniqueValue) {
        throw new StoreUniqueError("record-not-unique");
      }
    }
  }

  private async read<T>(fn: () => T): Promise<T> {
    this.consumeTransient("read");
    return fn();
  }

  loadCommand(entity: string, id: string): Promise<CommandRow | null> {
    return this.read(() => {
      const r = this.commands.get(`${entity}:${id}`);
      return r ? structuredClone(r) : null;
    });
  }

  private rows(entity: string, pred: (r: CommandRow) => boolean): CommandRow[] {
    return [...this.commands.values()].filter((r) => r.entity === entity && pred(r));
  }

  listByStatus(entity: string, status: CommandStatus[], limit: number): Promise<CommandRow[]> {
    return this.read(() =>
      this.rows(entity, (r) => status.includes(r.status))
        .slice(0, limit)
        .map((r) => structuredClone(r)),
    );
  }

  listDue(entity: string, until: number, limit: number): Promise<CommandRow[]> {
    const due = (r: CommandRow) => r.runAt ?? r.availableAt ?? null;
    return this.read(() =>
      this.rows(entity, (r) => {
        const t = due(r);
        return (r.status === "scheduled" || r.status === "running") && t != null && t <= until;
      })
        .sort((a, b) => due(a)! - due(b)!)
        .slice(0, limit)
        .map((r) => structuredClone(r)),
    );
  }

  listSteps(runKey: string): Promise<StepRow[]> {
    return this.read(() =>
      [...this.steps.values()].filter((s) => s.runKey === runKey).map((s) => structuredClone(s)),
    );
  }

  getStep(key: string): Promise<StepRow | null> {
    return this.read(() => {
      const s = [...this.steps.values()].find((x) => x.key === key);
      return s ? structuredClone(s) : null;
    });
  }

  /** Fires immediately with the current rows, then whenever the pending set changes. */
  subscribePending(entity: string, onChange: (rows: CommandRow[]) => void): () => void {
    const sub: Sub = { entity, fn: onChange, last: "" };
    this.subs.add(sub);
    this.fire(sub, true);
    return () => {
      this.subs.delete(sub);
    };
  }

  private fire(sub: Sub, force = false): void {
    const rows = this.rows(sub.entity, (r) => r.status === "pending");
    const sig = rows.map((r) => r.id).sort().join("|");
    if (!force && sig === sub.last) return;
    sub.last = sig;
    sub.fn(rows.map((r) => structuredClone(r)));
  }

  private notify(): void {
    for (const sub of [...this.subs]) {
      try {
        this.fire(sub);
      } catch {
        // a throwing subscriber must not fail an already-committed transaction
      }
    }
  }

  getSchedule(name: string): Promise<ScheduleRow | null> {
    return this.read(() => {
      const r = this.schedules.get(name);
      return r ? { ...r } : null;
    });
  }

  async putSchedule(row: ScheduleRow): Promise<void> {
    this.consumeTransient("transact");
    this.schedules.set(row.name, { ...row });
  }

  loadCronRun(id: string): Promise<CronRunRow | null> {
    return this.read(() => {
      const r = this.cronRuns.get(id);
      return r ? { ...r } : null;
    });
  }

  listDueCronRuns(until: number, limit: number): Promise<CronRunRow[]> {
    return this.read(() =>
      [...this.cronRuns.values()]
        .filter((r) => (r.status === "pending" || r.status === "running") && r.availableAt <= until)
        .sort((a, b) => a.availableAt - b.availableAt)
        .slice(0, limit)
        .map((r) => ({ ...r })),
    );
  }

  async tryCreateLock(slot: string, now: number): Promise<boolean> {
    this.consumeTransient("transact");
    if (this.locks.has(slot)) return false;
    this.locks.set(slot, { heartbeatAt: now });
    return true;
  }

  async heartbeatLock(slot: string, now: number): Promise<void> {
    this.consumeTransient("transact");
    if (!this.locks.has(slot)) throw new StoreMissingError("Updating entities that don't exist");
    this.locks.set(slot, { heartbeatAt: now });
  }

  readLock(slot: string): Promise<{ heartbeatAt: number } | null> {
    return this.read(() => {
      const l = this.locks.get(slot);
      return l ? { ...l } : null;
    });
  }

  async releaseLock(slot: string): Promise<void> {
    this.consumeTransient("transact");
    this.locks.delete(slot);
  }
}
