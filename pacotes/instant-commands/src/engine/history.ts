// Name resolution mirrors resolveStepName in
// openworkflow/dist/worker/step-history.js (openworkflow 0.11.0),
// Copyright OpenWorkflow contributors, licensed under Apache-2.0.
import type { StepRow } from "./store";

export class StepHistory {
  private readonly byName = new Map<string, StepRow>();
  private readonly resolved = new Set<string>();
  private readonly nextIndex = new Map<string, number>();

  constructor(steps: StepRow[]) {
    for (const s of steps) this.byName.set(s.name, s);
  }

  /** First call returns `base`; later ones `base:1`, `base:2`, ... */
  resolveName(base: string): string {
    if (base.startsWith("$")) throw new Error(`Step name "${base}" is reserved (names starting with "$")`);
    if (!this.resolved.has(base)) {
      this.resolved.add(base);
      return base;
    }
    for (let i = this.nextIndex.get(base) ?? 1; ; i++) {
      const name = `${base}:${i}`;
      if (this.resolved.has(name)) continue;
      this.nextIndex.set(base, i + 1);
      this.resolved.add(name);
      return name;
    }
  }

  cached(name: string): StepRow | undefined {
    return this.byName.get(name);
  }

  end(): StepRow | undefined {
    return this.byName.get("$end");
  }
}
