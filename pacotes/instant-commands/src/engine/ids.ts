import { createHash } from "node:crypto";

/** Fixed namespace for every deterministic id the engine derives. Never change it. */
export const IC_NAMESPACE = "5d0f3c1e-8a47-4b6e-9c52-1f7a3e9b2d84";

/** RFC 4122 version 5 (SHA-1) UUID. */
export function uuidv5(name: string, namespace: string = IC_NAMESPACE): string {
  const ns = Buffer.from(namespace.replace(/-/g, ""), "hex");
  const hash = createHash("sha1").update(ns).update(name, "utf8").digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function runKeyFor(entity: string, id: string, createdAt: number): string {
  return uuidv5(`${entity}:${id}:${createdAt}`);
}

export function stepId(runKey: string, name: string): string {
  return uuidv5(stepKey(runKey, name));
}

/** The unique `icSteps.key` of a step (the atomic fence; spec 5.2, R9). */
export function stepKey(runKey: string, name: string): string {
  return `${runKey}:${name}`;
}

export function cronRunId(name: string, scheduledFor: number): string {
  return uuidv5(`cron:${name}:${scheduledFor}`);
}

export function scheduledId(ownerRunKey: string, key: string): string {
  return uuidv5(`sched:${ownerRunKey}:${key}`);
}
