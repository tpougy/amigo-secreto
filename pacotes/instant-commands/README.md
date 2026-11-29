# instant-commands

Durable commands on top of [Instant](https://instantdb.com), for self-hosted setups.

Instant has no server functions and cannot enqueue work inside a transaction. This library packages
the usual workaround:

1. the client writes a `pending` row (a draw, a reopening, an account deletion): the **command**;
2. a worker picks it up and runs its handler as a durable workflow;
3. the worker writes the outcome on the same row, and the client follows it in real time.

> Status: lives in this repository as a private workspace package (`"private": true`), not
> published. Two APIs live side by side: **v2** (below; design:
> `docs/superpowers/specs/2026-11-28-instant-commands-wrapper-motor-design.md`) and the
> [v1 (legacy)](#v1-legacy) API built on OpenWorkflow (design:
> `docs/superpowers/specs/2026-11-25-instant-commands-design.md`).

## v2: commands in the schema

Commands are declared **inside the Instant schema**. The library wraps the Instant SDKs (`init` of
`@instantdb/svelte`, `@instantdb/core` and `@instantdb/admin`, same arguments, SDK types intact) and
adds a durable engine of its own that stores everything in Instant (no extra database):

- `schema()` adds the command entities, their links and the engine entities (`icSteps`, `icRuns`,
  `icSchedules`, `icWorker`) to the schema; `perms()` generates the rules.
- In the browser, `db.useCommand(name)` sends a command (one `create` of its row) and follows it.
- In the worker, `handler(schema.commands.x, { steps, run })` declares the code, `db.handle(...)`
  registers it and `db.startWorker()` runs it. **The command row is the run**: its status, phase,
  result and error live on it; completed steps are recorded in `icSteps`.

### Entry points

| Import | What it has | Browser-safe |
|---|---|---|
| `instant-commands/schema` | `schema`, `command`, `semCommandAberto`, `uniqueValue` | yes |
| `instant-commands/perms` | `perms`, `semCommandAberto` | yes |
| `instant-commands/svelte` | `init` (the `@instantdb/svelte` client plus `useCommand`) | yes |
| `instant-commands/core` | `init` (the `@instantdb/core` client plus `commandStore`) | yes |
| `instant-commands/admin` | `init` (the `@instantdb/admin` client plus `handle`, `cron`, `startWorker`, `stopWorker`), `handler`, `cron`, `commit`, `done`, types (`Passo`, `Register`, ...) | no |
| `instant-commands/testing` | `runCommand`, `testCommand`, `MemoryStore` | no |

### Complete example

The example is compiled by `testes/v2/tipos/readme.ts`; keep both in sync.

#### 1. Schema (`instant.schema.ts`, shared by the browser and the worker)

```ts
import { i } from "@instantdb/core";
import { command, schema as defineSchema, semCommandAberto } from "instant-commands/schema";

const isOrganizer = "auth.id != null && auth.id in data.ref('group.organizer.id')";
const isMember = "auth.id != null && auth.id in data.ref('group.participants.user.id')";

export const draw = command({
  entity: "draws",
  args: {
    group: command.link("groups", { reverse: "draws", onDelete: "cascade" }),
    round: i.number(),
  },
  // One draw per group and round: the front computes `drawKey`, the rules check it, the server refuses a
  // second one (`rejected.code === "duplicate"`). A failed draw releases its key.
  unique: { args: ["group", "round"], attr: "drawKey" },
  // While a draw is open, the app's rules refuse changes to the group's participants (see perms below).
  locks: "group",
  bind: { isOrganizer, isMember },
  allow: {
    create: "isOrganizer",
    view: "isMember || isOrganizer",
    delete: "isOrganizer", // required by onDelete: "cascade"
    link: { group: "auth.id in linkedData.ref('organizer.id')" },
  },
  rateLimit: { limits: [{ capacity: 10, refill: { amount: 10, period: "1 hour", type: "greedy" } }] },
  result: i.json<{ pairs: number }>(),
  errors: {
    GROUP_GONE: "This group no longer exists.",
    GROUP_CLOSED: "This group is closed.",
  },
  rejected: { duplicate: "This round was already drawn." },
  defaultErrorMessage: "The draw could not be completed. Try again.",
  deadline: "10m", // required with `locks`: an open draw never holds the lock longer than this
});

const _schema = defineSchema({
  entities: {
    $users: i.entity({ email: i.string().unique().indexed().optional() }),
    groups: i.entity({ title: i.string(), status: i.string() }),
    participants: i.entity({ name: i.string() }),
    pairs: i.entity({ giver: i.string(), receiver: i.string() }),
  },
  links: {
    groupOrganizer: {
      forward: { on: "groups", has: "one", label: "organizer" },
      reverse: { on: "$users", has: "many", label: "organizedGroups" },
    },
    participantGroup: {
      forward: { on: "participants", has: "one", label: "group", onDelete: "cascade" },
      reverse: { on: "groups", has: "many", label: "participants" },
    },
    participantUser: {
      forward: { on: "participants", has: "one", label: "user" },
      reverse: { on: "$users", has: "many", label: "participations" },
    },
    pairGroup: {
      forward: { on: "pairs", has: "one", label: "group", onDelete: "cascade" },
      reverse: { on: "groups", has: "many", label: "pairs" },
    },
  },
  commands: { draw },
});
type _AppSchema = typeof _schema;
export interface AppSchema extends _AppSchema {}
export const schema: AppSchema = _schema;
export default schema;
```

The result is a regular `InstantSchemaDef` (push it as usual) that also carries `schema.commands`.
Declarations are validated when the module loads (`CommandDefinitionError` lists every problem).

`command()` options:

| Option | Meaning |
|---|---|
| `entity` | The command entity (one row per request). The command's name is its key in `commands` (or `name`). |
| `args` | `i.*` attributes and `command.link(target, { reverse, onDelete?, name? })`. Link args are passed as ids. |
| `unique` | `{ args, attr? }`: one open-or-done command per combination of these args (links and integers only). `attr` defaults to `uniqueKey`. A `failed`/`cancelled` command releases it. |
| `locks` | A link arg. While a command is open (`pending`/`running`), rules built with `semCommandAberto(decl, path)` refuse changes. Requires `deadline`. |
| `bind`, `allow` | Instant rule pieces. `allow.create`/`view` are required; `delete` is needed when a link cascades; `allow.link` per link arg. `update`/`unlink` are always `false`. |
| `rateLimit` | Instant's rate limit shape, per user. |
| `result` | `i.json<T>()` (type only) or a Standard Schema, validated in the worker before `done` is written (synchronous schemas only): an invalid result ends `failed`/`UNEXPECTED` without retry (log `ic.invalid_result`, issue count only), and the schema's output (after transforms) is what gets stored. |
| `errors` | Business failure codes and the message the user sees. `UNEXPECTED`, `EXPIRED` and `CANCELLED` are reserved. |
| `rejected` | Messages for refusals of the send (`duplicate`, `rateLimited`, `denied`, `offline`, `invalid`). |
| `defaultErrorMessage` | Message for codes without an `errors` entry (e.g. `UNEXPECTED`). Not used for `EXPIRED`/`CANCELLED`. |
| `expiredMessage` | Message for `EXPIRED` (written on the row and shown by the front). Default: "The request expired before it could run. Check your device clock and try again." |
| `deadline` | Counted from the first start; past it the command ends `failed`/`EXPIRED` (retries stop there too). Enforced by a watchdog even while a step hangs: at the deadline the worker writes the `EXPIRED` terminal and stops waiting; nothing the hung step does afterwards is written (a write it had already sent may still land; `$end` keeps the outcome single). A `ctx.sleep` wakes up at the deadline at the latest (and then expires). |
| `maxQueueAge` | Default `"1h"`: a request older than this when the worker would start it ends `failed`/`EXPIRED` without running (`runAt` counts for scheduled commands). `null` disables. |

#### 2. Rules (`instant.perms.ts`)

```ts
import type { InstantRules } from "@instantdb/core";
import { perms } from "instant-commands/perms";
import { semCommandAberto } from "instant-commands/schema";
import schema, { draw, type AppSchema } from "./instant.schema";

const appRules = {
  groups: { allow: { view: "true", create: "auth.id != null", update: "auth.id in data.ref('organizer.id')", delete: "false" } },
  participants: {
    bind: { noOpenDraw: semCommandAberto(draw, "group") },
    allow: {
      view: "true",
      create: "auth.id != null && noOpenDraw",
      update: "noOpenDraw",
      delete: "noOpenDraw",
    },
  },
  pairs: { allow: { view: "auth.id in data.ref('group.organizer.id')", create: "false", update: "false", delete: "false" } },
} satisfies InstantRules<AppSchema>;

// The app's rules plus the generated ones (the command entities and the engine's entities).
const rules: InstantRules<AppSchema> = perms(schema, appRules);
export default rules;
```

A client `create` of a command must be `status: "pending"`, `attempts: 0`, with the engine fields,
`result`, `error`, `errorCode` and `phase` empty, the `unique` value correct and within the rate
limit. Clients can never `update` a command; the engine entities are closed to clients.

#### 3. The handler (`worker/draw.ts`)

```ts
import { id } from "@instantdb/admin";
import { handler, type Passo } from "instant-commands/admin";
import schema, { type AppSchema } from "../instant.schema";

// Once, in the worker: types `Passo<...>`, `s.db` and `Passo<"draw">` with the app schema.
declare module "instant-commands/admin" {
  interface Register {
    schema: AppSchema;
  }
}

type Load = { groupId: string; participants: string[] };

/** A read-only step: memoized by name (at least once). Its output holds only ids. */
async function load(s: Passo<"draw">, group: string): Promise<Load> {
  const { groups } = await s.db.query({ groups: { $: { where: { id: group } }, participants: {} } });
  const g = groups[0];
  if (!g) return s.fail("GROUP_GONE");
  if (g.status === "closed") return s.fail("GROUP_CLOSED");
  return { groupId: g.id, participants: g.participants.map((p) => p.id).sort() };
}

/** The writing step: `s.done` applies the chunks and ends the command `done`, exactly once. */
function savePairs(s: Passo<typeof schema.commands.draw>, l: Load) {
  const n = l.participants.length;
  const pairs = l.participants.map((giver, k) => ({ giver, receiver: l.participants[(k + 1) % n]! }));
  return s.done(
    [
      ...pairs.map((p) => s.db.tx.pairs[id()]!.create(p).link({ group: l.groupId })),
      // upsert: false: if the group was deleted meanwhile, the whole transaction is refused.
      s.db.tx.groups[l.groupId]!.update({ status: "drawn" }, { upsert: false }),
    ],
    { pairs: pairs.length },
  );
}

export const drawHandler = handler(schema.commands.draw, {
  retry: "padrao", // or "longo", or { maximumAttempts, initialInterval, backoffCoefficient, maximumInterval }
  queue: { by: "group" }, // commands with the same group run one at a time
  steps: { load, savePairs }, // the key is the step name
  async run(ctx, { group }) {
    const l = await ctx.steps.load(group);
    ctx.progress("drawing"); // the front shows it as `phase`
    return ctx.steps.savePairs(l);
  },
});
```

`handler(decl, options)`:

| Option | Meaning |
|---|---|
| `steps` | Named step functions `(s, ...args)`. `ctx.steps.<name>(...args)` runs one as a durable step; the key is the name, stable across renames and minification. Names starting with `$` are reserved. |
| `run(ctx, args)` | Orchestrates the steps. Returns the result, or a step's `s.done(...)`. |
| `retry` | `"padrao"` (10 attempts, 1 s → 100 s), `"longo"` (300 attempts, 1 s → 60 s) or a partial policy. Attempts that fail leave only counters, never exception text. Validated by `handler()`/`cron()`: an unknown preset or key, an unparsable interval (`"100ms"`, `"1s"`, `"5m"`, `"2h"`, `"7d"`), a coefficient ≤ 0 or a negative/non-integer `maximumAttempts` throws `CommandDefinitionError`. |
| `queue` | `{ by: arg }`: commands with the same value of that arg (any command type) run one at a time, in memory. |
| `onFailure(f)` | Chunks applied in the failure transaction (`f.command`, `f.code`, `f.db`). |
| `afterFailure(f)` | Best-effort effects after the failure is written. |

The step context (`Passo<typeof schema.commands.x>` or `Passo<"x">`) has `db` (the admin db),
`command` (the row, with typed `args`), and:

- `s.done(chunks, result)`: one transaction with the chunks, the step guard and the terminal; ends `done`.
- `s.commit(chunks, output)`: same, intermediate; `output` becomes the step's value. Outside the
  context use the standalone `commit(...)`/`done(...)` exports.
- `return s.fail("CODE")`: ends `failed` with a declared code, without retry.
- `s.progress(phase)`: writes `phase`, buffered until the next commit/done (or alone after 300 ms).

`run` also gets `ctx.step(name, fn, ...args)` (a one-off step), `ctx.sleep("5m")` (durable sleep),
`ctx.schedule.after(when, schema.commands.y, args, { key })` and `ctx.schedule.cancel(schema.commands.y, { key })`
(chunks to put in a commit/done; see [Scheduling](#scheduling-and-cancelling)). A thrown error in a
step is retried with backoff; when the attempts run out the command ends `failed`/`UNEXPECTED`.
A commit/done holds at most 500 operations (a larger one is a definition error).

#### 4. A cron (`worker/cleanup.ts`)

```ts
import { cron, type CronStepCtx } from "instant-commands/admin";

/** Deletes the engine's step rows older than 30 days (this is the app's job). */
async function purgeOldSteps(s: CronStepCtx) {
  const cutoff = Date.now() - 30 * 24 * 3_600_000; // inside the step: `run` must stay deterministic
  const { icSteps } = await s.db.query({ icSteps: { $: { where: { createdAt: { $lt: cutoff } }, limit: 500 } } });
  return s.commit(
    icSteps.map((r) => s.db.tx.icSteps[r.id]!.delete()),
    { deleted: icSteps.length },
  );
}

export const cleanup = cron({
  name: "cleanup-steps",
  schedule: "0 3 * * *",
  timezone: "America/Sao_Paulo",
  steps: { purgeOldSteps },
  async run(ctx) {
    await ctx.steps.purgeOldSteps();
  },
});
```

A cron has the same context without `command`, `done` and `fail`. Each run is a row of `icRuns`.
`runOnStart: true` also runs it when the worker starts. The schedule and time zone are validated when
declared.

#### 5. The worker (`worker/main.ts`)

```ts
import { init } from "instant-commands/admin";
import schema from "../instant.schema";
import { drawHandler } from "./draw";
import { cleanup } from "./cleanup";

const db = init({
  appId: process.env.INSTANT_APP_ID!,
  adminToken: process.env.INSTANT_ADMIN_TOKEN!,
  apiURI: process.env.INSTANT_API_URI,
  schema,
});
db.handle(drawHandler);
db.cron(cleanup);
await db.startWorker(); // throws if a command of the schema has no handler
```

`startWorker` options: `concurrency` (2), `pollMs` (30 s, for scheduled commands, sleeps and
backoffs; `pending` commands arrive by subscription), `resubscribeMs` (5 min), `drainMs` (20 s),
`lockSlot`, `log(ev, fields)` (one JSON line per event by default; fields hold only ids, counts,
codes and class names), `devReplayTwice`, `handleSignals` (default true: SIGTERM/SIGINT stop the
worker and exit 0).

On start, every `running` command is replayed (its completed steps return their recorded outputs)
and every `pending` one is picked up.

#### 6. The front (Svelte 5)

```ts
// app/src/lib/instant.ts: only the import changes
import { init } from "instant-commands/svelte";
import schema from "../../../instant.schema";

export const db = init({ appId: "<app id>", schema });
```

```svelte
<script lang="ts">
  import { db } from "$lib/instant";
  let { group } = $props();
  // A getter keeps the scope reactive (e.g. an id that loads later).
  const draw = db.useCommand("draw", { latest: () => ({ group: group.id }) });
</script>

<button onclick={() => draw({ group: group.id, round: group.round + 1 })} disabled={!draw.canSend}>
  Draw
</button>
{#if draw.rejected}<p>{draw.rejected.message}</p>{/if}
{#if draw.running}<p>{draw.phase === "drawing" ? "Drawing..." : "Starting..."}</p>{/if}
{#if draw.done}<p>{draw.result.pairs} pairs drawn!</p>{/if}
{#if draw.error}<p>{draw.error.message}</p>{/if}
```

What `useCommand` returns is callable (send) and reactive:

| Field | Meaning |
|---|---|
| `sending` | From the call until the server confirms or refuses the row. |
| `rejected` | `{ code, message }` when the send was refused before any row existed: `duplicate`, `rateLimited`, `denied`, `offline`, `invalid`. Cleared by the next send. |
| `id`, `status`, `phase`, `result` | The command followed: the last one sent, or with `latest`, the newest (by `createdAt`) whose args match the scope. |
| `error` | `{ code, message }` for `failed` and `cancelled` commands; codes are the declared ones plus `UNEXPECTED`, `EXPIRED` (message: `expiredMessage` or its default), `CANCELLED` (message: "The request was cancelled."). |
| `open`, `running`, `done`, `failed`, `canSend` | Shortcuts; `open` is `pending` or `running`, `canSend` is `!open && !sending`. |

Without Svelte, `init` from `instant-commands/core` adds `db.commandStore(name, options)` with
`send`, `subscribe`, `current`, `setLatest` and `destroy`.

#### 7. Tests of the handler (`worker/draw.test.ts`)

```ts
import { init } from "@instantdb/admin";
import { runCommand, testCommand } from "instant-commands/testing";

// The real engine against an in-memory store, with faults injected; `db` is what steps get as `s.db`.
const { outcome, store } = await runCommand(drawHandler, { group: "g1", round: 1 }, {
  db: fakeDb,
  faults: [{ kind: "loseResponse", when: (ops) => ops.some((o) => o.op === "business") }],
});
// outcome: { kind: "done", result: { pairs: 3 } }; store.businessLog.length === 1

// The full path against a test app: the send goes through the rules, the engine runs the handler.
const admin = init({ appId: process.env.TEST_APP_ID!, adminToken: process.env.TEST_ADMIN_TOKEN!, schema });
const organizer = { db: admin.asUser({ email: "organizer@example.com" }) };
const view = await testCommand(schema, [drawHandler], admin).as(organizer).send("draw", { group, round: 1 });
// view.status === "done", or view.rejected when the rules refused the send
```

- `runCommand(def, args, { store?, db?, faults?, id?, devReplayTwice?, log? })` seeds a `pending`
  command and runs it until it ends; retries and sleeps advance a virtual clock (no waiting). It
  returns `{ outcome, store }` (`outcome.kind`: `done`, `failed`, `cancelled`, `gone`). Faults:
  `loseResponse` (applied, but the engine sees an error), `transient` (n failures),
  `rejectBusiness`. Each run is replayed a second time (determinism check) unless
  `devReplayTwice: false`.
- `testCommand(schema, handlers, adminDb).as({ db }).send(name, args)` sends as the user, runs that
  one command in-process (no worker lock, no `queue`; retries wait in real time, up to `timeoutMs`,
  default 60 s) and resolves with the `CommandView` read as the user. Use a test app, and do not run
  a worker of the same app at the same time.

### Guarantees

**Exactly once:** the business chunks of a `commit`/`done` are applied in one transaction with a
guard row of `icSteps` whose `key` (`<runKey>:<step>`) is a unique attribute, created under a random
entity id. A repeated step (lost response, replay, crash, a second worker) is refused by the guard,
and the engine reads the recorded output instead of reapplying. Every commit/done also writes the
command row with `upsert: false`, so a deleted command refuses the whole transaction (no ghost
writes). The terminal (`$end`) is created once: `failed` never overwrites `done`, and nothing runs
after `done`.

**At least once:**

- Steps without a commit (reads, computations) are memoized by name: after a crash before their
  output is recorded they run again.
- **External effects** (email, HTTP) can repeat. Make them idempotent or tolerate repeats.
- **Never call `db.transact` inside a step if you need exactly once**: return the chunks through
  `s.commit`/`s.done` instead. A direct `transact` is at least once.

**Rules for handler code:**

- **Determinism:** the code of `run` outside the steps must take the same path on every replay. No
  `Date.now()`, `Math.random()`, `id()` or reads there: do them inside a step. Outside production
  every run is replayed a second time to catch this early; an incompatible step order fails the
  command (`UNEXPECTED`).
- **Step outputs hold only ids, counts and codes**, never personal data: they are stored in
  `icSteps`. A step that needs personal data reads it itself.
- Step names starting with `$` are reserved for the engine.

### Operating the worker

- **Production MUST set `NODE_ENV=production`.** Otherwise `devReplayTwice` is on and every run is
  replayed a second time (correct, but twice the reads).
- **One worker per project.** The `icWorker` lock (unique `slot`, heartbeat) avoids duplicate work,
  but it is an optimization: correctness comes from the step guards. **Deploy with checks disabled**
  (e.g. Dokku `checks:disable`) so the old container stops before the new one starts.
- On SIGTERM the worker stops taking work, waits for running commands (up to `drainMs`), releases
  the lock and exits.
- A `running` command is never left behind: an unexpected engine error is retried with backoff,
  and every poll (`pollMs`) also scans `running` rows, not only at boot.
- `EXPIRED`: past `deadline` (watchdog, see `command()` options) or older than `maxQueueAge` before
  the first start. A user whose device clock is far behind can hit `maxQueueAge` (`createdAt` comes
  from the device); the default message tells them to check the clock.
- Delete old `icSteps` rows yourself (the cron above). Commands are app data: the engine never
  deletes them.

### Scheduling and cancelling

- `ctx.schedule.after(when, cmd, args, { key })` creates a `scheduled` command with a deterministic
  id derived from the owner and `key`: repeating the step never duplicates it. **If the target
  declares `unique`**, a second schedule with the same args (from another command) collides on the
  unique value and fails the scheduling step (`UNEXPECTED` after the retries). Args the target's
  unique value refuses (e.g. a non-integer) are a definition error: `failed`/`UNEXPECTED` without retry.
- `ctx.schedule.cancel(cmd, { key })` marks `cancelRequested`; the engine ends the command
  `cancelled` when it picks it up or between steps. **It reaches only a command scheduled by the
  same run with the same `key`** (the id derives from the run and `key`); it cannot cancel commands
  created elsewhere. **Cancelling a scheduled command that does not exist fails the step after its
  retries.** Schedule and cancel only what you know exists.
- A cancelled command keeps no `errorCode`/`error` on the row; the front shows code `CANCELLED`.

### Crons

- After downtime, a cron runs **once** to catch up (not once per missed slot).
- Runs of the same cron can overlap if a run outlasts its interval.
- `runOnStart` within the same minute as a scheduled slot merges into that slot.

### Front notes

- `useCommand` (and `commandStore().send`) **never throw**: refusals land in `rejected`.
- `latest` accepts a getter for a reactive scope; a plain object is read once. A scope with a missing
  value follows nothing.
- A `cancelled` command has `error.code === "CANCELLED"` with `failed: false`: check `error`, not
  only `failed`.
- Offline (default `offline: "reject"`): the send is refused with `offline` instead of queuing a
  request that would fire days later; `{ offline: "queue" }` lets the SDK queue it. Offline
  detection reads the SDK's internal connection status (`_reactor.status`): the SDK is pinned at
  `1.0.67`, and a test pins that field.
- A send that timed out is reported `offline`, but the store keeps watching: if the row lands, it is
  adopted.

### Server notes (instantdb-rust)

- Concurrent creates with the **same entity id merge** instead of failing; only unique attributes are
  atomic. Hence the random guard ids plus a unique `key`. Use random ids for business rows too.
- The server sometimes returns a bogus `record-not-unique` (record type `"triples"`, no attribute)
  for two concurrent transactions writing the same new value; the engine resends it, then treats it
  as transient.
- `request.time` is not usable in rules, so there is no `createdAt` rule: the engine clamps a
  `createdAt` more than 60 s in the future to "now" before the first run.
- `createdAt` and `finishedAt` are `i.date()` (the same types as v1, so pushing v2 over a v1 app only
  adds). The engine and the front write epoch ms numbers; the engine reads them back as epoch ms
  (an ISO string is converted).

### Tests of this package

```sh
bun run test   # tsc (project + README example), unit tests, integration tests against the test apps
```

Integration tests need, in the repository's root env file: `IC2_TEST_APP_ID` and
`IC2_TEST_ADMIN_TOKEN` (app `instant-commands-teste-v2`, schema pushed with
`testes/v2/push-app-teste.sh`) for v2, and `IC_TEST_APP_ID`/`IC_TEST_ADMIN_TOKEN` for v1. The
consumer app's local development uses `INSTANT_DEV_APP_ID`/`INSTANT_DEV_ADMIN_TOKEN`
(app `amigo-secreto-dev`). See `.env.example` at the repository root.

## v1 (legacy)

The v1 API (`defineCommand`, `initCommands`, OpenWorkflow-based runner) is kept unchanged for
existing code.

### Entry points

| Import | What it has | Browser-safe |
|---|---|---|
| `instant-commands` | `defineCommand`, types, error classes | yes |
| `instant-commands/schema` | `commandEntities`, `commandLinks` | yes |
| `instant-commands/perms` | `mergePerms` | yes |
| `instant-commands/client` | `sendCommand`, `subscribeCommand`, `waitForCommand` | yes |
| `instant-commands/worker` | `initCommands` (returns `defineHandler`, `defineSchedule`, `createRunner`), `fail`, `failCommand`, types | no |

The browser-safe entry points never import `@instantdb/admin`, `openworkflow` or anything under
`worker/`. The documentation uses the alias `ic` with a namespace import
(`import * as ic from "instant-commands/worker"`); importing by name works the same.

### Complete example

#### 1. The command (shared by the browser and the worker)

```ts
// commands/draw.ts
import { i } from "@instantdb/core";
import { z } from "zod";
import * as ic from "instant-commands";

export const draw = ic.defineCommand({
  name: "draw",          // workflow name in OpenWorkflow and in logs; stable even if the entity is renamed
  entity: "draws",       // where commands live; also the rate limit key
  fields: {
    round: i.number(),
    key: i.string().unique(), // `<groupId>:<round>`: one draw per group and round
  },
  links: {
    drawGroup: {
      forward: { on: "draws", has: "one", label: "group", onDelete: "cascade" },
      reverse: { on: "groups", has: "many", label: "draws" },
    },
  },
  bind: {
    isOrganizer: "auth.id in data.ref('group.organizer.id')",
  },
  allow: {
    create: "isOrganizer && data.round > 0",
    view: "isOrganizer",
    delete: "isOrganizer", // required by onDelete: "cascade"
    link: { group: "auth.id in linkedData.ref('organizer.id')" },
  },
  rateLimit: { limits: [{ capacity: 5, refill: { amount: 5, period: "1 hour", type: "greedy" } }] },
  result: z.object({ pairs: z.number().int() }), // or i.json<{ pairs: number }>() for a type only
});
```

| Field | Required | Meaning |
|---|---|---|
| `name` | yes | workflow name |
| `entity` | yes | Instant entity that stores the commands |
| `fields` | no | input values, as Instant `i.*` builders; they become entity attributes |
| `links` | no | inputs that point at existing records, in Instant's link format. Each needs `forward.on === entity` and `forward.has === "one"` |
| `bind` | no | CEL aliases, as in `perms.ts` |
| `allow.create` / `allow.view` | yes | who may create and see commands |
| `allow.delete` | no (`"false"`); required with `onDelete: "cascade"` | who may delete |
| `allow.link` | no | per link (key = `forward.label`), an extra check on `linkedData` at creation |
| `rateLimit` | no | an Instant `$rateLimits` bucket, applied per user |
| `result` | no (result is `null`) | `i.json<T>()` (type only) or a Standard Schema (zod, valibot, arktype), which also validates at runtime |

`defineCommand` validates the declaration when the module loads and throws `CommandDefinitionError`
with a readable message (reserved field names, `update`/`unlink` rules, unknown identifiers in
`allow`, `data.ref('...')` with a first segment that is not a link or field, and so on).

Standard attributes are added to every command entity: `status`
(`"pending" | "running" | "done" | "failed"`), `error`, `result`, `attempts`, `createdAt`,
`finishedAt`. These names, and `id`, are reserved in `fields`.

#### 2. Schema and permissions

```ts
// instant.schema.ts
import { i } from "@instantdb/core";
import { commandEntities, commandLinks } from "instant-commands/schema";
import { draw } from "./commands/draw";

const commands = [draw] as const;

const _schema = i.schema({
  entities: {
    $users: i.entity({ email: i.string().unique().indexed().optional() }),
    groups: i.entity({ title: i.string(), status: i.string() }),
    ...commandEntities(commands),
  },
  links: {
    groupOrganizer: {
      forward: { on: "groups", has: "one", label: "organizer" },
      reverse: { on: "$users", has: "many", label: "organizedGroups" },
    },
    ...commandLinks(commands),
  },
});
type _AppSchema = typeof _schema;
export interface AppSchema extends _AppSchema {}
export const schema: AppSchema = _schema;
```

```ts
// instant.perms.ts
import type { InstantRules } from "@instantdb/core";
import { mergePerms } from "instant-commands/perms";
import { draw } from "./commands/draw";
import type { AppSchema } from "./instant.schema";

const basePerms = {
  groups: {
    allow: { view: "true", create: "isOwner", update: "isOwner", delete: "isOwner" },
    bind: { isOwner: "auth.id in data.ref('organizer.id')" },
  },
} satisfies InstantRules<AppSchema>;

export default mergePerms(basePerms, [draw] as const);
```

`mergePerms` returns `basePerms` plus, for each command:

- `create`: `rateLimit.<entity>.limit(auth.id) && (<allow.create>) && data.status == 'pending' && data.attempts == 0 && data.error == null && data.result == null && data.finishedAt == null`
  (the rate limit comes first, so even denied attempts spend a token);
- `update: "false"` and `unlink: "false"`: only the worker, as admin, changes the status;
- `link` on the command side is allowed only at creation (`actions.data == 'create'`), plus your `allow.link` check;
- the reverse side of each link gets `link`/`unlink` set to `"true"`;
- `$rateLimits.<entity>` when the command has a `rateLimit`.

It does not mutate `basePerms`. If `basePerms` already defines the command's entity, its rate limit
key, or a generated `link`/`unlink` rule, or the list repeats a command, it fails (at compile time
with a readable sentence, and at runtime with `CommandDefinitionError`). The compile-time check only
sees keys surely present in a literal base; a base annotated as `InstantRules<AppSchema>` is checked
at runtime only. The order of the commands does not matter, even when a link of one points at the
entity of another.

#### 3. The worker

```ts
// worker/commands.ts: binds the app schema once
import * as ic from "instant-commands/worker";
import type { AppSchema } from "../instant.schema";

export const { defineHandler, defineSchedule, createRunner } = ic.initCommands<AppSchema>();
export type Ctx<C extends ic.Command> = ic.HandlerContext<C, AppSchema>;
```

```ts
// worker/handlers/draw.ts
import * as ic from "instant-commands/worker";
import { draw } from "../../commands/draw";
import { defineHandler, type Ctx } from "../commands";
import type { AppSchema } from "../../instant.schema";

async function loadGroup(db: Ctx<typeof draw>["db"], drawId: string) {
  const { draws } = await db.query({ draws: { $: { where: { id: drawId } }, group: {} } });
  return draws[0]?.group ?? null;
}

async function applyDraw(db: Ctx<typeof draw>["db"], command: Ctx<typeof draw>["command"], groupId: string) {
  // The business write and the completion go in one transaction.
  await db.transact([
    db.tx.groups[groupId].update({ status: "drawn" }),
    command.complete({ pairs: 12 }),
  ]);
}

async function runDraw({ db, command, step }: Ctx<typeof draw>) {
  const group = await step.run("load", loadGroup, db, command.id);
  if (!group) ic.fail("The group no longer exists"); // narrows `group`
  await step.run("apply", applyDraw, db, command, group.id);
}

// Runs in the same transaction that marks the command `failed`, on every failure path. It releases
// the reservation the command holds (its unique `key`) so the same draw can be sent again. Do not
// roll back business state here (the command's effects may never have happened) and keep side
// effects in `onEvent`.
function releaseKey({ db, command }: ic.FailureContext<typeof draw, AppSchema>) {
  if (typeof command.key !== "string") return [];
  return [db.tx.draws[command.id].update({ key: `${command.key}:failed:${command.id}` })];
}

export const drawHandler = defineHandler(draw, runDraw, { version: "1", onFailure: releaseKey });
```

```ts
// worker/main.ts
import { init } from "@instantdb/admin";
import { OpenWorkflow } from "openworkflow";
import { BackendSqlite } from "openworkflow/sqlite";
import type * as ic from "instant-commands/worker";
import { schema, type AppSchema } from "../instant.schema";
import { createRunner, defineSchedule } from "./commands";
import { drawHandler } from "./handlers/draw";

const db = init({
  appId: process.env.INSTANT_APP_ID!,
  adminToken: process.env.INSTANT_ADMIN_TOKEN!,
  apiURI: process.env.INSTANT_API_URI,
  schema,
});
const ow = new OpenWorkflow({ backend: BackendSqlite.connect("/data/ow.db") });

async function countGroups({ db }: ic.ScheduleContext<AppSchema>) {
  const { groups } = await db.query({ groups: {} });
  return groups.length;
}
const stats = defineSchedule({ name: "count-groups", cron: "0 * * * *", run: countGroups });

function logEvent(event: ic.RunnerEvent) {
  console.log(JSON.stringify(event));
  if (event.type === "command.failed" && event.command === "draw") {
    // The command ended `failed`; `event.error` is the message stored on it.
    // React here: close a screen, send an alert.
  }
}

const runner = createRunner({
  ow,
  db,
  handlers: [drawHandler],
  schedules: [stats],
  trigger: { type: "webhook", publicUrl: process.env.WEBHOOK_URL! }, // https://my-worker.app.example/ic/hook
  onEvent: logEvent,
});
await runner.start();
process.on("SIGTERM", () => void runner.stop().then(() => process.exit(0)));
```

**How a command ends**

- `ic.fail(message)` ends it as `failed`, with `message` in `error`, and is never retried (also when
  called inside a step). Only messages you pass to `fail` or `failCommand` reach the database.
- `ic.failCommand(command, id, message)` returns a transaction chunk that marks *another* command
  `failed` (e.g. pending siblings), for use in your own `db.transact`. Use `ic.fail` for the
  command's own failure and `failCommand` only for *other* commands.
- An unexpected exception, once the step's retries are exhausted, ends it as `failed` with the
  generic `defaultErrorMessage` (default `"Could not complete the command"`, configurable in
  `defineHandler` options). The exception's own message goes only to `onEvent`.
- `command.complete(result?)` returns a chunk (`done`, `result`, `finishedAt`) to put in the same
  `db.transact` as the business write. If the handler returns without calling it, the library
  writes `done` itself, using the returned value as `result`.
- A command that is already `done` or `failed` is never overwritten by the library.
- An exception thrown outside any step (directly in the handler's body) fails the command
  immediately, without retry: only steps are retried.
- Step names starting with `ic:` are reserved for the library's internal steps.
- `onFailure` (a `defineHandler` option) adds your writes to the same transaction in which the
  library writes `failed`, on every failure path: `ic.fail`, an unexpected exception, an invalid
  result, an invalid input and the step limit.
  - It receives `{ db, command, reason, error }`, where `reason` is
    `"fail" | "error" | "invalid_result" | "invalid_input" | "step_limit"`. `command` is re-read at
    failure time and holds only the command's own fields and `id`; for `"invalid_input"` its fields
    are `unknown` and only the ones present are included (fields stored as `null` are omitted too).
    It returns transaction chunks (or a promise of them).
  - It must never call `db.transact`, and it may run more than once (replay), so do not put side
    effects in it; use `onEvent` (`command.failed`) for those. Keep the extras simple (writes to the
    command's own record): extras that deterministically make Instant fail with a non-4xx error
    are retried with the internal step and can re-run the handler.
  - Fallbacks keep a broken hook from leaving the command `running`. If the hook throws, returns a
    non-array or returns an element that is not a transaction chunk, `failed` is written alone and
    an extra `run.failed` event has an `error` starting with `"onFailure: "`
    (`"onFailure: must return transaction chunks"` for the non-chunk case). If Instant rejects the
    transaction (an `InstantAPIError` 4xx, except 408 and 429), `failed` is written alone and an
    extra `run.failed` event has `error: "onFailure rejected: <message>"`. Other transaction errors
    propagate and the internal step is retried; on the step-limit path, which runs outside any
    step, `failed` is written alone instead.
  - Because of these fallbacks, `onEvent` may receive an additional `run.failed` whose `error`
    starts with `onFailure`. To act once per failed command, use `command.failed` (see below)
    instead of filtering `run.failed` on that prefix.
  - It does not run when the command no longer exists or is already `done` or `failed` (including
    when the handler marked it `failed` with `failCommand` in its own transaction).

`defineHandler(command, fn, { version, retryPolicy, defaultErrorMessage, onFailure })`: `version` is the
OpenWorkflow workflow version; change it when steps change incompatibly.

`step.run(name, fn, ...args)` runs `fn(...args)` as a durable step (also
`step.run({ name, retryPolicy }, fn, ...args)`). `args` are checked against `fn`'s parameters.
The return value is stored as JSON and typed as such (a `Date` comes back as a `string`).

#### 4. The client

```ts
import { init } from "@instantdb/core";
import * as ic from "instant-commands/client";
import { draw } from "./commands/draw";
import { schema } from "./instant.schema";

const db = init({ appId: "app-id", schema });

function showState(state: ic.CommandState<typeof draw>) {
  if (state === null) return; // the command is gone
  if (state.status === "done") console.log(state.result?.pairs);
  if (state.status === "failed") console.log(state.error);
}

async function onDrawClick(groupId: string) {
  const id = await ic.sendCommand(db, draw, { group: groupId, round: 1, key: `${groupId}:1` });
  const stop = ic.subscribeCommand(db, draw, id, showState);
  const final = await ic.waitForCommand(db, draw, id, { timeoutMs: 30_000 }); // for scripts and tests
  stop();
  return final;
}
```

- `sendCommand(db, command, input)` validates `input` (throws `CommandInputError` before reaching
  the server), writes a `pending` command with its links, and returns a branded `CommandId`. If a
  rule denies it, Instant's error is passed through.
- `subscribeCommand(db, command, id, callback)` calls back on every change (state is `null` if the
  command disappears) and returns the unsubscribe function. The `result` is validated; if it fails,
  `result` is `null` and `resultIssues` lists the problems.
- `waitForCommand` resolves with the final state (`done` or `failed`), and rejects on timeout
  (default 30 s) or if the command disappears.
- They work with `@instantdb/core` and the packages that wrap it (React, Svelte); they use only
  `transact` and `subscribeQuery`.

### The two notice modes

Both only change *how the runner learns* that commands are pending. Checking, dispatching and
handlers are the same. Set it with `trigger`.

| | `webhook` (recommended for production) | `subscription` |
|---|---|---|
| How | Instant POSTs a signed notice to the worker for each created command | the worker subscribes to the pending commands over WebSocket |
| Needs | a public HTTPS address for the worker | nothing beyond the admin token |
| Safety net | sweep on start and every `sweepEveryMs` (default 5 min) | re-subscribe every `resubscribeEveryMs` (default 10 min); errors re-subscribe with backoff 1, 2, 5, 10, 30 s |
| Use | production | local development, tests, no public address |

```ts
trigger: { type: "webhook", publicUrl: "https://my-worker.app.example/ic/hook" }
trigger: { type: "subscription" }
```

Webhook options (only `publicUrl` is required):

| Option | Default |
|---|---|
| `publicUrl` | required; the address registered in Instant. The route served is its path |
| `server` | `"builtin"`: `runner.start()` runs a `Bun.serve` with `POST <path>` and `GET <healthPath>`. `"external"`: no server; mount `runner.webhookHandler` (`(req: Request) => Promise<Response>`) in your own |
| `port` | `process.env.PORT`, or `3000` |
| `healthPath` | `/health` |
| `sweepEveryMs` | `300_000` |
| `maxBodyBytes` | `65_536` (larger bodies get `413`) |

On `runner.start()` the webhook is registered in Instant (`ensureWebhook`): it finds the webhook for
`publicUrl` and creates, updates or re-enables it, with `namespaces` equal to the entities of the
registered handlers and `actions: ["create"]`. A new command needs no change in Instant. The route
answers `401` for an invalid signature, `413` for a large body, `503` when dispatching fails (Instant
retries), and never `410` (Instant would disable the webhook). The notice is only a bell: just the id
is used and the command is re-read from the database.

`runner.port` is the builtin server's port once started (useful with `port: 0`).

`createRunner({ concurrency })` sets how many runs execute at the same time (default `2`).

With `server: "external"`, the route still verifies signatures with the admin SDK: a signature whose
key id is not yet known makes the SDK fetch Instant's JWKS (`<apiURI>/.well-known/webhooks/jwks.json`,
then cached per key), so the worker must be able to reach the Instant API.

`onEvent(event)` receives structured events (`webhook.ensured`, `webhook.received`,
`webhook.rejected`, `sweep`, `subscribed`, `resubscribed`, `delivery`, `run.started`, `run.done`,
`run.failed`, `command.failed`, `run.skipped`, `run.invalid_input`, `subscription.error`). Events
never carry command fields other than the id. `run.failed` also reports failures to dispatch (a
sweep query, the engine, fetching a webhook's payloads), with `error` and, when known, `command` and
`commandId`; a failing entity does not stop the sweep of the others. `onEvent` is synchronous: an
async reaction (a stream write, an alert) must catch its own errors, since an unhandled rejection is
not swallowed.

`command.failed` (`{ type, command, commandId, error }`) is the signal to react to a command that
ended `failed` (close a screen, send an alert). `error` is the message stored on the command: the one
passed to `ic.fail`, or `defaultErrorMessage` for an unexpected exception, an invalid result, an
invalid input or the step limit. It is emitted after the path's own event (`run.failed` or
`run.invalid_input`) and before the extra `run.failed` from an `onFailure` error. `run.failed`, in
contrast, is a diagnostic: it also fires on dispatch and sweep hiccups, may repeat, and carries the
technical message.

- It is also emitted when the handler marked its own command `failed` with `failCommand`, whether it
  then returns or throws; `error` is then the stored message.
- It is delivered once in normal operation. It can be lost if the process dies between the write of
  `failed` and the emit, and in a rare replay of a final internal step (e.g. when the handler marked
  itself `failed`) it can be repeated. Keep the reaction idempotent and, for anything that must not
  be missed, also check the command's `status`.
- It is not emitted when the command was deleted or was already `done`/`failed` before the run
  started, for siblings marked with `failCommand` before they started (a sibling that is already
  running emits its own `command.failed` when its run ends), or for dispatch and sweep hiccups (those
  only produce `run.failed`).

`createRunner` checks (throws `CommandDefinitionError`; the same mistakes are compile errors) that
each command has one handler, that names and entities are unique, and that no schedule is named like
a command.

### Deployment (webhook mode)

**Never enable `INSTANT_WEBHOOK_ALLOW_INSECURE` on the Instant server.** It is global to every app on
that server: a leaked admin token from any project would become access to your internal network
(Instant would POST to internal services, and the first 256 characters of each response are stored in
the event history, readable with the same token).

**One project = one worker = one domain = one webhook.** No central webhook router.

| Project | Worker | `WEBHOOK_URL` |
|---|---|---|
| `<project>` | `<project>-worker` | `https://<project>-worker.app.example/ic/hook` |

- The worker is called only by Instant; browsers never talk to it.
- Restrict the worker's reverse proxy to the address Instant calls from, so the internet gets `403`.
  Example for nginx on Dokku (`/home/dokku/<app>/nginx.conf.d/only-the-host.conf`, then
  `dokku proxy:build-config <app>`):

  ```nginx
  allow 172.17.0.0/16;
  deny all;
  ```

  The range is a coarse filter: it is the Docker bridge, so any container on that host passes. The
  real protection is the **Ed25519 signature**, which the route always verifies. Use the whole
  `/16` and not the single container IP, which changes if the Instant container is recreated; if
  Instant runs on a custom Docker network, check the source IP in the app's nginx access log.
- The worker serves only the webhook route and the health path, so restricting the whole app is fine.
  `/health` is then `403` from outside too; Dokku's deploy checks run internally.
- Keep the OpenWorkflow database on a persistent volume (`/data/ow.db` above).
- Test on this setup: the command reached `done` in under 10 s; with the worker stopped, the command
  stayed `pending` and was completed by the start-up sweep (under 30 s) after restart.

### Known limitations and notes

- **No compare-and-set in Instant.** In rare cases two runs of the same command can overlap, and a
  step can be repeated after a crash. Handlers must tolerate re-execution. Before writing on behalf
  of a command, re-read it (`command.complete()` inside a `transact` does an `update` on an id that
  may have been deleted meanwhile).
- **`fail` must be imported** (`import { fail }`) or used as `ic.fail`, never destructured from the
  handler context, or TypeScript will not narrow after `if (!x) fail(...)`. It is not offered in the
  context for that reason.
- **`result` Standard Schemas must validate synchronously.** A schema that returns a `Promise` is a
  definition error.
- **An invalid result from `command.complete()` inside a step surfaces only after that step's
  retries.** Call `validateResult(command, value)` (imported from `instant-commands`, the root entry
  point) first to fail fast.
- **`onEvent` may receive exception messages.** Treat it as sensitive (logs, not the client). Do not
  rely on it to throw: exceptions in it are swallowed.
- **A failed `runner.start()` cannot be retried in the same process.** Restart the process.
- **OpenWorkflow's step limit (1000 step attempts per run) is final.** The command is marked
  `failed` with `defaultErrorMessage` and no retry run is opened for it.
- **The nginx `allow` rule is a coarse filter.** The Ed25519 signature is the real protection.
- **Spreading `commandEntities` / `commandLinks` silently overwrites** an app entity or link with the
  same name. `mergePerms` catches the entity when it has rules, but not a link or an entity without
  rules. Do not reuse names.
- **TypeScript 6.0.x with `@instantdb/core` 1.0.67** types attribute values in query results as
  `any` (entity names and keys stay typed). With TypeScript 5.9 they are fully typed; this
  package's own type tests run under TypeScript 5.9.3.
- **Use the `defineSchedule` returned by `initCommands`**: it gets compile-time name checks against
  the handlers' commands.
- Type a handler declared as a separate function with the `Ctx` alias above:
  `HandlerContext<C>` without the schema parameter has a `db` of unknown schema.

### Tests

```sh
bun run test   # tsc --noEmit, unit tests and integration tests against a dedicated Instant test app
```

Integration tests need `IC_TEST_APP_ID` and `IC_TEST_ADMIN_TOKEN` (app `instant-commands-teste`) in
the repository's root env file. The webhook end-to-end test (`testes/e2e`) runs on a real host and is
not part of `bun run test`. The v1 example above is compiled by `testes/tipos/readme.ts`.
