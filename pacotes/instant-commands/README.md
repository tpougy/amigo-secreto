# instant-commands

Durable commands on top of [Instant](https://instantdb.com), for self-hosted setups.

Instant has no server functions and cannot enqueue work inside a transaction. This library packages
the usual workaround:

1. the client writes a `pending` row (a draw, a reopening, an account deletion): the **command**;
2. a worker picks it up and runs its handler as a durable workflow;
3. the worker writes the outcome on the same row, and the client follows it in real time.

> Status: lives in this repository as a private workspace package (`"private": true`), not
> published. Design: `docs/superpowers/specs/2026-11-28-instant-commands-wrapper-motor-design.md`.
> The earlier OpenWorkflow-based API (v1) was removed; its design stays in
> `docs/superpowers/specs/2026-11-25-instant-commands-design.md` for history.

## Commands in the schema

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
| `instant-commands/schema` | `schema`, `command`, `noOpenCommand`, `uniqueValue` | yes |
| `instant-commands/perms` | `perms`, `noOpenCommand` | yes |
| `instant-commands/svelte` | `init` (the `@instantdb/svelte` client plus `useCommand`) | yes |
| `instant-commands/core` | `init` (the `@instantdb/core` client plus `commandStore`) | yes |
| `instant-commands/admin` | `init` (the `@instantdb/admin` client plus `handle`, `cron`, `startWorker`, `stopWorker`), `handler`, `cron`, `commit`, `done`, types (`Step`, `Register`, ...) | no |
| `instant-commands/testing` | `runCommand`, `testCommand`, `MemoryStore` | no |

### Complete example

The example is compiled by `testes/tipos/readme.ts`; keep both in sync.

#### 1. Schema (`instant.schema.ts`, shared by the browser and the worker)

```ts
import { i } from "@instantdb/core";
import { command, schema as defineSchema, noOpenCommand } from "instant-commands/schema";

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
    groups: i.entity({ title: i.string(), status: i.string(), eventAt: i.number().indexed().optional() }),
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
| `locks` | A link arg. While a command is open (`pending`/`running`), rules built with `noOpenCommand(decl, path)` refuse changes. Requires `deadline`. |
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
import { noOpenCommand } from "instant-commands/schema";
import schema, { draw, type AppSchema } from "./instant.schema";

const appRules = {
  groups: { allow: { view: "true", create: "auth.id != null", update: "auth.id in data.ref('organizer.id')", delete: "false" } },
  participants: {
    bind: { noOpenDraw: noOpenCommand(draw, "group") },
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
import { handler, type Step } from "instant-commands/admin";
import schema, { type AppSchema } from "../instant.schema";

// Once, in the worker: types `Step<...>`, `s.db` and `Step<"draw">` with the app schema.
declare module "instant-commands/admin" {
  interface Register {
    schema: AppSchema;
  }
}

type Load = { groupId: string; participants: string[] };

/** A read-only step: memoized by name (at least once). Its output holds only ids. */
async function load(s: Step<"draw">, group: string): Promise<Load> {
  const { groups } = await s.db.query({ groups: { $: { where: { id: group } }, participants: {} } });
  const g = groups[0];
  if (!g) return s.fail("GROUP_GONE");
  if (g.status === "closed") return s.fail("GROUP_CLOSED");
  return { groupId: g.id, participants: g.participants.map((p) => p.id).sort() };
}

/** The writing step: `s.done` applies the chunks and ends the command `done`, exactly once. */
function savePairs(s: Step<typeof schema.commands.draw>, l: Load) {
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
  retry: "default", // or "long", or { maximumAttempts, initialInterval, backoffCoefficient, maximumInterval }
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
| `retry` | `"default"` (10 attempts, 1 s → 100 s), `"long"` (300 attempts, 1 s → 60 s) or a partial policy. Attempts that fail leave only counters, never exception text. Validated by `handler()`/`cron()`: an unknown preset or key, an unparsable interval (`"100ms"`, `"1s"`, `"5m"`, `"2h"`, `"7d"`), a coefficient ≤ 0 or a negative/non-integer `maximumAttempts` throws `CommandDefinitionError`. |
| `queue` | `{ by: arg }`: commands with the same value of that arg (any command type) run one at a time, in memory. |
| `onFailure(f)` | Chunks applied in the failure transaction (`f.command`, `f.code`, `f.db`). |
| `afterFailure(f)` | Best-effort effects after the failure is written. |

The step context (`Step<typeof schema.commands.x>` or `Step<"x">`) has `db` (the admin db),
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

#### 4. A cron (`worker/close-groups.ts`)

```ts
import { cron, type CronStepCtx } from "instant-commands/admin";

/** Closes drawn groups whose event is over: app data, so an app cron. */
async function closePastGroups(s: CronStepCtx) {
  const now = Date.now(); // inside the step: `run` must stay deterministic
  const { groups } = await s.db.query({
    groups: { $: { where: { status: "drawn", eventAt: { $lt: now } }, limit: 500 } },
  });
  return s.commit(
    groups.map((g) => s.db.tx.groups[g.id]!.update({ status: "closed" }, { upsert: false })),
    { closed: groups.length },
  );
}

export const closeGroups = cron({
  name: "close-past-groups",
  schedule: "0 3 * * *",
  timezone: "America/Sao_Paulo",
  steps: { closePastGroups },
  async run(ctx) {
    await ctx.steps.closePastGroups();
  },
});
```

A cron has the same context without `command`, `done` and `fail`. Each run is a row of `icRuns`.
`runOnStart: true` also runs it when the worker starts. The schedule and time zone are validated when
declared.

Crons are for the app's own periodic work. The engine's history (`icSteps`, `icRuns`) is not: the
worker cleans it up by itself with a built-in cron (see [Engine history cleanup](#engine-history-cleanup)).

#### 5. The worker (`worker/main.ts`)

```ts
import { init } from "instant-commands/admin";
import schema from "../instant.schema";
import { drawHandler } from "./draw";
import { closeGroups } from "./close-groups";

const db = init({
  appId: process.env.INSTANT_APP_ID!,
  adminToken: process.env.INSTANT_ADMIN_TOKEN!,
  apiURI: process.env.INSTANT_API_URI,
  schema,
});
db.handle(drawHandler);
db.cron(closeGroups);
// Also registers the built-in `ic-history-cleanup` cron (see "Engine history cleanup").
await db.startWorker({ history: { timezone: "America/Sao_Paulo" } }); // throws if a command has no handler
```

`startWorker` options: `concurrency` (2), `pollMs` (30 s, for scheduled commands, sleeps and
backoffs; `pending` commands arrive by subscription), `resubscribeMs` (5 min), `drainMs` (20 s),
`lockSlot`, `log(ev, fields)` (one JSON line per event by default; fields hold only ids, counts,
codes and class names), `devReplayTwice`, `handleSignals` (default true: SIGTERM/SIGINT stop the
worker and exit 0), `history` (the built-in cleanup cron, see "Engine history cleanup").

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
- Old `icSteps` and finished `icRuns` rows are deleted by the built-in `ic-history-cleanup` cron
  (see "Engine history cleanup"). Commands are app data: the engine never deletes them.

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

### Engine history cleanup

Every step leaves a row in `icSteps` and every cron run a row in `icRuns`; nothing in the engine
needs them once a run is long over. So `startWorker` registers a built-in cron named
`ic-history-cleanup` and no project has to write one. It is on by default: the example above only
passes `history` to set the time zone.

Each run deletes:

- every `icSteps` row with `createdAt` older than the retention, whatever the status of its command
  or run (a run that old is long past any deadline or retries);
- every finished (`done`, `failed`, `cancelled`) `icRuns` row with `finishedAt` older than the retention.

`pending` and `running` runs are never touched, and neither are command rows: commands are app data
(the app decides if and when to delete them). The deletions go in batches of at most 500 operations,
each batch a durable step (after a crash, the run resumes after the last committed batch); one run does at most 200 batches
(100,000 rows) and leaves the rest to the next run. Otherwise it is a normal cron: each run is an
`icRuns` row and shows up in the worker log (`ic.cron.*` events).

```ts
await db.startWorker({
  history: { retentionDays: 30, schedule: "0 5 * * *", timezone: "America/Sao_Paulo" },
});
```

| Option | Default |
| --- | --- |
| `retentionDays` | `30` (positive integer) |
| `schedule` | `"0 5 * * *"` |
| `timezone` | the process time zone (as in `cron()`; UTC only if the process runs in UTC) |

Invalid values throw `CommandDefinitionError` from `startWorker`, before anything starts. Pass
`history: false` to turn it off (then the history grows until you clean it up yourself).
Registering your own cron named `ic-history-cleanup` is a definition error unless `history` is
`false`.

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
`testes/push-app-teste.sh`). The
consumer app's local development uses `INSTANT_DEV_APP_ID`/`INSTANT_DEV_ADMIN_TOKEN`
(app `amigo-secreto-dev`). See `.env.example` at the repository root.
