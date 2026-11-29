// The README's v2 example, file by file, with imports pointing at src/ (the README uses the package names).
// Compiled on its own by `tsc --noEmit -p tsconfig.readme.json` (part of `bun run test`): it registers its
// own schema with `declare module`, which would clash with the test app's registration in the main project.
// Keep it in sync with README.md.

// ---- instant.schema.ts -----------------------------------------------------------------------
import { i } from "@instantdb/core";
import { command, schema as defineSchema, noOpenCommand } from "../../src/schema";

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

// ---- instant.perms.ts ------------------------------------------------------------------------
import type { InstantRules } from "@instantdb/core";
import { perms } from "../../src/perms";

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
export const rules: InstantRules<AppSchema> = perms(schema, appRules);

// ---- worker/draw.ts --------------------------------------------------------------------------
import { id } from "@instantdb/admin";
import { cron, handler, init as initWorker, type CronStepCtx, type Step } from "../../src/admin";

// Once, in the worker: types `Step<...>`, `s.db` and `Step<"draw">` with the app schema.
declare module "../../src/admin" {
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

// ---- worker/close-groups.ts ------------------------------------------------------------------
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

// ---- worker/main.ts --------------------------------------------------------------------------
export async function main() {
  const db = initWorker({
    appId: process.env.INSTANT_APP_ID!,
    adminToken: process.env.INSTANT_ADMIN_TOKEN!,
    apiURI: process.env.INSTANT_API_URI,
    schema,
  });
  db.handle(drawHandler);
  db.cron(closeGroups);
  // Also registers the built-in `ic-history-cleanup` cron (see "Engine history cleanup").
  await db.startWorker({ history: { timezone: "America/Sao_Paulo" } }); // throws if a command has no handler
}

// ---- app/src/lib/instant.ts (front, Svelte 5) ------------------------------------------------
import { init as initSvelte } from "../../src/front/svelte.svelte";

export const front = initSvelte({ appId: "<app id>", schema });

// ---- app/src/routes/group/DrawPanel.svelte (inside <script lang="ts">) -----------------------
export function drawPanel(group: { id: string; round: number }) {
  // A getter keeps the scope reactive (e.g. an id that loads later).
  const drawCmd = front.useCommand("draw", { latest: () => ({ group: group.id }) });
  const onclick = () => drawCmd({ group: group.id, round: group.round + 1 }); // never throws
  const text = drawCmd.rejected
    ? drawCmd.rejected.message
    : drawCmd.running
      ? drawCmd.phase === "drawing"
        ? "Drawing..."
        : "Starting..."
      : drawCmd.done
        ? `${drawCmd.result!.pairs} pairs drawn!`
        : drawCmd.error
          ? drawCmd.error.message
          : "";
  return { onclick, disabled: !drawCmd.canSend, text };
}

// ---- worker/draw.test.ts ---------------------------------------------------------------------
import { runCommand, testCommand } from "../../src/admin/testing";
import { init as initAdmin } from "@instantdb/admin";

export async function testInMemory() {
  // The real engine against an in-memory store; `db` is what the steps receive as `s.db`.
  const fakeDb = {} as never;
  const { outcome, store } = await runCommand(drawHandler, { group: "g1", round: 1 }, {
    db: fakeDb,
    faults: [{ kind: "loseResponse", when: (ops) => ops.some((o) => o.op === "business") }],
  });
  return { outcome, applied: store.businessLog.length };
}

export async function testOnTestApp() {
  const admin = initAdmin({
    appId: process.env.TEST_APP_ID!,
    adminToken: process.env.TEST_ADMIN_TOKEN!,
    schema,
  });
  const organizer = { db: admin.asUser({ email: "organizer@example.com" }) };
  const view = await testCommand(schema, [drawHandler], admin).as(organizer).send("draw", { group: "<group id>", round: 1 });
  return view.status; // "done" | "failed" | ...; view.rejected when the rules refused the send
}
