// Types of the v2 declaration layer, plus the tiny browser-safe runtime pieces they describe (LinkArg, isAttr).
import type { DataAttrDef, EntityDef } from "@instantdb/core";
import type { StandardSchemaV1 } from "@standard-schema/spec";

declare const DECL_BRAND: unique symbol;

/** A link arg: the command row links to one `target`; the target sees many commands under `reverse`. */
export class LinkArg<
  T extends string = string,
  R extends string = string,
  N extends string | undefined = string | undefined,
> {
  readonly kind = "link" as const;
  constructor(
    readonly target: T,
    readonly reverse: R,
    readonly onDelete: "cascade" | undefined,
    readonly name: N,
  ) {}
}

/** `DataAttrDef` is a type-only export of @instantdb/core, so attributes are recognized by shape. */
export function isAttr(v: unknown): v is DataAttrDef<any, any, any, any> {
  return typeof v === "object" && v !== null && typeof (v as { valueType?: unknown }).valueType === "string" && "config" in v;
}

export type ArgDef = DataAttrDef<any, any, any, any> | LinkArg<string, string, string | undefined>;

export type RateLimitSpec = {
  limits: { capacity: number; refill?: { amount?: number; period?: string; type?: "interval" | "greedy" } }[];
};

export type RejectedCode = "duplicate" | "rateLimited" | "denied" | "offline" | "invalid";

/** Error codes the engine itself writes; a command may not declare them. */
export const RESERVED_ERROR_CODES = ["UNEXPECTED", "EXPIRED", "CANCELLED"] as const;
export type ReservedErrorCode = (typeof RESERVED_ERROR_CODES)[number];

/**
 * Message of an EXPIRED failure (R14) when the declaration has no `expiredMessage`. A request
 * usually expires because it waited too long to start, often a device clock far behind.
 */
export const DEFAULT_EXPIRED_MESSAGE = "The request expired before it could run. Check your device clock and try again.";
/** Message of a cancelled command in the front view (code CANCELLED). */
export const DEFAULT_CANCELLED_MESSAGE = "The request was cancelled.";

export type CommandSpecV2 = {
  entity: string;
  args: Record<string, ArgDef>;
  unique?: { args: readonly string[]; attr?: string };
  locks?: string;
  bind?: Record<string, string>;
  allow: { create: string; view: string; delete?: string; link?: Record<string, string> };
  rateLimit?: RateLimitSpec;
  result?: DataAttrDef<any, any, any, any> | StandardSchemaV1;
  errors?: Record<string, string>;
  rejected?: Partial<Record<RejectedCode, string>>;
  defaultErrorMessage: string;
  /** Message of an EXPIRED failure (deadline or max queue age); defaults to `DEFAULT_EXPIRED_MESSAGE`. */
  expiredMessage?: string;
  deadline?: string;
  maxQueueAge?: string | null;
  name?: string;
};

/** A declared command: the spec plus what `command()` resolved at declaration time. */
export type CommandDecl<S extends CommandSpecV2 = CommandSpecV2> = {
  readonly spec: S;
  readonly entity: S["entity"];
  /** `spec.name`, else the key in `schema({ commands })` (set by `schema()`), else the entity. */
  name: string;
  /** Attribute holding the unique value, or null without `unique`. */
  readonly uniqueAttr: string | null;
  readonly deadlineMs: number | null;
  /** null = no limit. Defaults to 1 h. */
  readonly maxQueueAgeMs: number | null;
  readonly [DECL_BRAND]: true;
};

export type { DECL_BRAND };

type Prettify<T> = { [K in keyof T]: T[K] } & {};
type ValueOf<A> = A extends DataAttrDef<infer V, any, any, any> ? V : never;
type SpecOf<D> = D extends CommandDecl<infer S> ? S : never;
type ArgsSpec<D> = SpecOf<D>["args"];
type RequiredArgKeys<A> = {
  [K in keyof A]: A[K] extends LinkArg<any, any, any> ? K : A[K] extends DataAttrDef<any, true, any, any> ? K : never;
}[keyof A];
type ArgValue<X> = X extends LinkArg<any, any, any> ? string : ValueOf<X>;

/** Input args of a command: each link as its target id, data args by value (optional ones optional). */
export type CommandArgs<D> = Prettify<
  { [K in RequiredArgKeys<ArgsSpec<D>>]: ArgValue<ArgsSpec<D>[K]> } & {
    [K in Exclude<keyof ArgsSpec<D>, RequiredArgKeys<ArgsSpec<D>>>]?: ArgValue<ArgsSpec<D>[K]> | undefined;
  }
>;

/** Business error codes declared in `errors`. */
export type DeclaredErrorCode<D> = SpecOf<D> extends { errors: infer E } ? Extract<keyof E, string> : never;

/** Every error code a command can end with: the declared ones plus the engine's reserved ones. */
export type CommandErrorCode<D> = DeclaredErrorCode<D> | ReservedErrorCode;

type ResultSpecOf<S> = S extends { result: infer R } ? R : never;
/** `T` of `i.json<T>()`, the Standard Schema output, or `null` without `result`. */
export type CommandResult<D> = ResultFromSpec<ResultSpecOf<SpecOf<D>>>;
type ResultFromSpec<R> = [R] extends [never]
  ? null
  : R extends DataAttrDef<infer V, any, any, any>
    ? V
    : R extends StandardSchemaV1
      ? StandardSchemaV1.InferOutput<R>
      : null;

export type CommandStatusV2 = "pending" | "scheduled" | "running" | "done" | "failed" | "cancelled";

/** Attributes every command entity gets. */
export type StandardAttrsV2<R> = {
  status: DataAttrDef<CommandStatusV2, true, true>;
  createdAt: DataAttrDef<Date, true, true>;
  attempts: DataAttrDef<number, true, false>;
  availableAt: DataAttrDef<number, false, true>;
  runAt: DataAttrDef<number, false, true>;
  phase: DataAttrDef<string, false, false>;
  result: DataAttrDef<R, false, false>;
  errorCode: DataAttrDef<string, false, false>;
  error: DataAttrDef<string, false, false>;
  finishedAt: DataAttrDef<Date, false, false>;
  version: DataAttrDef<string, false, false>;
  deadlineAt: DataAttrDef<number, false, false>;
  cancelRequested: DataAttrDef<boolean, false, false>;
};

type DataArgs<A> = { [K in keyof A as A[K] extends LinkArg<any, any, any> ? never : K]: A[K] };
type UniqueAttrOf<S> = S extends { unique: { attr: infer U extends string } }
  ? { [K in U]: DataAttrDef<string, true, false, true> }
  : S extends { unique: object }
    ? { uniqueKey: DataAttrDef<string, true, false, true> }
    : {};

/** Attributes of a command's entity. */
export type CommandAttrs<S extends CommandSpecV2> = StandardAttrsV2<CommandResult<CommandDecl<S>>> &
  DataArgs<S["args"]> &
  UniqueAttrOf<S>;

type LinkNameOf<E extends string, K extends string, L> = L extends LinkArg<any, any, infer N>
  ? [N] extends [string]
    ? string extends N
      ? `${E}${Capitalize<K>}`
      : N
    : `${E}${Capitalize<K>}`
  : never;

/** Instant links generated from a command's link args. */
export type CommandLinks<S extends CommandSpecV2> = {
  [K in keyof S["args"] & string as S["args"][K] extends LinkArg<any, any, any>
    ? LinkNameOf<S["entity"], K, S["args"][K]>
    : never]: S["args"][K] extends LinkArg<infer T, infer R, any>
    ? { forward: { on: S["entity"]; has: "one"; label: K; onDelete?: "cascade" }; reverse: { on: T; has: "many"; label: R } }
    : never;
};

type UnionToIntersection<U> = (U extends unknown ? (x: U) => void : never) extends (x: infer I) => void ? I : never;

export type CommandsEntities<C> = {
  [K in keyof C as C[K] extends CommandDecl<infer S> ? S["entity"] : never]: C[K] extends CommandDecl<infer S>
    ? EntityDef<CommandAttrs<S>, {}, void>
    : never;
};

export type CommandsLinks<C> = [keyof C] extends [never]
  ? {}
  : Prettify<UnionToIntersection<{ [K in keyof C]: C[K] extends CommandDecl<infer S> ? CommandLinks<S> : {} }[keyof C]>>;
