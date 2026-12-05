# instant-commands V3 (wrapper + motor próprio): plano de implementação

> **Nomenclatura:** este plano chama o motor próprio de "v2"; no registro oficial ele é a **V3** (a V2 é a spec de 2026-11-27, superada). Nomes de recurso como `instant-commands-teste-v2`, `testes/v2/` e `IC2_` ficaram assim. Executado; em produção desde 2026-11-28. Registro das versões: `docs/README.md`.

> **Para agentes:** SUB-SKILL OBRIGATÓRIA: use superpowers:subagent-driven-development (recomendado) ou superpowers:executing-plans para implementar este plano tarefa por tarefa. Os passos usam checkbox (`- [ ]`).

**Objetivo:** construir, em `pacotes/instant-commands`, a nova API: o `db` do Instant estendido no front e no worker, commands declarados no schema, e um motor durável próprio com estado no Instant. A v1 continua funcionando ao lado até o plano de migração.

**Arquitetura:**
- **Declaração compartilhada** (`src/define/`, segura para o navegador): `command()`, `schema()`, `perms()`.
- **Front** (`src/front/`): `commandStore` independente de framework e o adaptador Svelte, que faz `Object.assign` sobre o `db` do Svelte.
- **Motor** (`src/engine/`):
  - fala com o armazenamento pela interface `Store`, com `MemoryStore` para testes e `InstantStore` para produção;
  - executa por replay (modelo OpenWorkflow 0.11);
  - garante "uma vez só" com `create` de ids determinísticos, e existência com `update({ upsert: false })`.
- **Worker** (`src/admin/`): `init` do admin estendido, com `handle`, `cron`, `startWorker` e `stopWorker`.

**Stack:** Bun 1.4.5, TypeScript 5.9.3, `@instantdb/core|admin|svelte` 1.0.67, Svelte 5 (runes), `croner` (versão exata fixada na instalação), servidor instantdb-rust.

**Spec:** `docs/superpowers/specs/2026-11-28-instant-commands-wrapper-motor-design.md` (revisão 2). Leia antes de cada tarefa a seção indicada.

**Plano seguinte:** `docs/superpowers/plans/2026-11-28-migracao-instant-commands-motor.md`, com a migração do amigo-secreto e o corte. Ele depende deste.

## Restrições globais

- **SDKs** `@instantdb/core`, `@instantdb/admin` e `@instantdb/svelte` em **1.0.67**, considerados congelados. TypeScript 5.9.3 nos testes de tipos do pacote.
- **Nenhum comando de shell cita `.env`.** Rode tudo pelos scripts do `package.json` ou pelos scripts de `infra/instant/`, que carregam o ambiente sozinhos.
- **Logs:** JSON de uma linha, só com ids, contagens, códigos e **classe** do erro. Nunca mensagem de exceção, e-mail, nome ou argumento.
- **O motor nunca grava texto de exceção no banco.** Grava só códigos (`errorCode`) e a mensagem do `errors` da declaração.
- **Escritas:**
  - toda escrita do motor na linha do command usa `update(..., { upsert: false })`;
  - todo registro de passo ou terminal usa `create`.
- **Os testes de integração usam o app dedicado `instant-commands-teste-v2`** (env `IC2_TEST_APP_ID` / `IC2_TEST_ADMIN_TOKEN`), nunca os apps do amigo-secreto.
- **A v1** (`src/*.ts`, `src/worker/`, entradas `./client`, `./worker`) **não é alterada.** As entradas `./schema` e `./perms` ganham os exports novos sem remover os antigos.
- **Código da biblioteca em inglês** (nomes, comentários, README), como na v1. Mensagens para o usuário final vêm sempre do app.
- **Copiou trecho do OpenWorkflow (Apache-2.0)?** Mantenha um comentário com o aviso de copyright e o arquivo de origem.
- **Valores fixados pela spec ou por este plano:**

  | Item | Valor |
  |---|---|
  | Status do command | `pending \| scheduled \| running \| done \| failed \| cancelled` |
  | "Aberto" | `pending \| running` |
  | Nome reservado do terminal | `$end` |
  | Teto de operações por `commit`/`done` | 500 |
  | Concorrência padrão | 2 |
  | `maxQueueAge` padrão | `"1h"` |
  | Retenção | 30 dias |
  | Consulta periódica | 30 s |
  | Reassinatura | 5 min |
  | Buffer da fase | 300 ms |
  | Espera no `SIGTERM` | 20 s |
  | Heartbeat da trava | 10 s (velha após 30 s) |
  | `MAX_TIMER_DELAY_MS` | `2_147_483_647` |

- **Presets de retry** (fórmula de `openworkflow/dist/core/backoff.js`: `min(initial * coef^(attempt-1), max)`):
  - `"padrao"` = `{ maximumAttempts: 10, initialInterval: "1s", backoffCoefficient: 2, maximumInterval: "100s" }` (o `DEFAULT_STEP_RETRY_POLICY` do OpenWorkflow);
  - `"longo"` = `{ maximumAttempts: 300, initialInterval: "1s", backoffCoefficient: 2, maximumInterval: "60s" }` (o `RETRY_PASSO_PADRAO` atual).

## Foco da revisão

Situações que a spec implica mas nenhum teste natural cobre. Cada uma ganha teste na tarefa dona:

1. **Worker em loop de quedas** (cai três vezes no mesmo command): o command termina `done` com as escritas de negócio aplicadas uma vez, sem estourar tentativas. Teste na Tarefa 4.
2. **Instant fora do ar ou lento por minutos:** erros transitórios em `transact` e consultas entram em retry com backoff, nunca terminam em `UNEXPECTED` antes de esgotar o preset, e não produzem terminal. Teste na Tarefa 5.
3. **Passo que devolve algo não-JSON** (`Date`, `undefined` dentro de objeto, `BigInt`, função) ou lança algo que não é `Error`: saída normalizada como o OpenWorkflow faz (`Date` vira string), `BigInt`/função falham o passo com classe clara, e nada de texto de exceção é gravado. Teste na Tarefa 4.
4. **Rajada de 50 commands `pending` de escopos diferentes e iguais:** a concorrência é respeitada, todos terminam, e a serialização por escopo não deixa outros escopos sem atendimento. Teste na Tarefa 6.
5. **`runAt` a 40 dias** (maior que o teto do `setTimeout`): o timer é limitado e reprogramado; o command não dispara antes nem fica esquecido. Teste na Tarefa 6.

---

### Task 1: Apps de teste/dev e protótipo das garantias

Fixa, como testes, o que o design supõe do servidor e do SDK. Se algum teste mostrar o contrário, **pare e reporte**: o design muda antes de seguir.

**Arquivos:**
- Modificar: `infra/instant/instant-apps.sh`. Acrescentar os apps `instant-commands-teste-v2` e `amigo-secreto-dev`, gravando `IC2_TEST_APP_ID`, `IC2_TEST_ADMIN_TOKEN`, `INSTANT_DEV_APP_ID` e `INSTANT_DEV_ADMIN_TOKEN`; a conferência passa de 7 para 11 variáveis.
- Modificar: `infra/instant/instant-cli.sh`. Novos alvos `ic2` e `dev`.
- Criar: `pacotes/instant-commands/testes/v2/app/schema.ts` e `perms.ts`. O schema mínimo tem `grupos { titulo, status }`, `$users` e uma entidade `notas { chave: unique, valor: json, criadaEm: number }` com regra `create` usando `request.time`.
- Criar: `pacotes/instant-commands/testes/v2/push-app-teste.sh`, igual ao da v1 com o alvo `ic2` e os caminhos `testes/v2/app/*`.
- Criar: `pacotes/instant-commands/testes/v2/helpers.ts`, com `adminIC2()`, `novoPrefixo()`, `criarUsuarioIC2()` (como `testes/helpers.ts`, com as variáveis `IC2_*`).
- Teste: `pacotes/instant-commands/testes/v2/integracao/garantias.test.ts`.
- Teste de tipos: `pacotes/instant-commands/testes/v2/tipos/assign-svelte.ts`.
- Modificar: `pacotes/instant-commands/package.json`. O script `test` passa a incluir `testes/v2/integracao`, e entram as dependências `@instantdb/svelte: "1.0.67"` e `svelte` (mesma versão do `app/package.json`).

**Interfaces:**
- Produz: `adminIC2(): InstantAdminDatabase<TestSchemaV2>`, `criarUsuarioIC2(prefixo): { id, email, db }` (db = `asUser`), e o arquivo `testes/v2/garantias.json` (`{ "requestTimeNoCel": boolean }`), gravado pelo teste e lido pela Tarefa 9.

- [ ] **Passo 1:** rodar `infra/instant/instant-apps.sh` (cria os apps e grava as credenciais). Esperado: `variáveis preenchidas: 11/11`.
- [ ] **Passo 2:** escrever `garantias.test.ts`, com cada caso como um `test` contra o app `ic2`:
  - `create` de id existente recusa com `body.type === "validation-failed"` e mensagem contendo `"Creating entities that exist"`;
  - `update(..., { upsert: false })` de id inexistente recusa (`"Updating entities that don't exist"`), e de id apagado também, sem recriar;
  - `unique` duplicado recusa com `record-not-unique`;
  - nos três casos, outra escrita no mesmo `transact` **não** é aplicada;
  - `update(..., { upsert: false })` repetindo o valor atual de um campo é aceito e não lança;
  - `transact` de 500 operações simples termina em menos de 5 s;
  - um usuário (`asUser`) cria `notas` com `criadaEm = Date.now()` (aceito) e com `criadaEm = Date.now() + 10 * 60_000` (recusado, se a regra com `request.time` for suportada). Grava `{ requestTimeNoCel: true | false }` em `testes/v2/garantias.json`.
- [ ] **Passo 3:** `testes/v2/push-app-teste.sh`, depois `bun run test:one testes/v2/integracao/garantias.test.ts`. Esperado: tudo PASS, exceto o caso de `request.time`, que pode registrar `false` sem falhar.
- [ ] **Passo 4:** push de um schema "estendido". Em `testes/v2/app/schema.ts`, exportar `Object.assign(i.schema({...}), { commands: { x: { marker: true } } })` como default e rodar `testes/v2/push-app-teste.sh`. Esperado: o push aplica sem erro (`constructor.name === "InstantSchemaDef"` preservado).
- [ ] **Passo 5:** escrever `tipos/assign-svelte.ts`:
  - `const db = Object.assign(init({ appId: "x", schema }), { extra: () => 1 as const })`, com `init` de `@instantdb/svelte`;
  - asserções de tipo (`expectTypeOf` caseiro com `satisfies` e `// @ts-expect-error`) de que `db.useQuery({ grupos: {} })` mantém o tipo do resultado, `db.transact` aceita `db.tx.grupos[id].update({ titulo: "a" })` e recusa `{ inexistente: 1 }`, e `db.extra()` é `1`.
- [ ] **Passo 6:** `cd pacotes/instant-commands && bunx tsc --noEmit -p .`. Esperado: sem erros.
- [ ] **Passo 7:** commit: `test(instant-commands): apps v2/dev e garantias do servidor para o motor`.

### Task 2: Ids determinísticos, `Store` e `MemoryStore`

**Arquivos:**
- Criar: `src/engine/ids.ts`, `src/engine/store.ts`, `src/engine/memory-store.ts`.
- Teste: `src/engine/ids.test.ts`, `src/engine/memory-store.test.ts`.

**Interfaces** (produz; todas as tarefas do motor usam):

```ts
// ids.ts
export const IC_NAMESPACE: string;                       // uuid fixo, gerado uma vez e escrito no código
export function uuidv5(name: string, namespace?: string): string;  // RFC 4122 v5 (SHA-1 via node:crypto)
export function runKeyFor(entity: string, id: string, createdAt: number): string; // uuidv5(`${entity}:${id}:${createdAt}`)
export function stepId(runKey: string, name: string): string;                     // uuidv5(`${runKey}:${name}`)
export function cronRunId(name: string, scheduledFor: number): string;            // uuidv5(`cron:${name}:${scheduledFor}`)
export function scheduledId(ownerRunKey: string, key: string): string;            // uuidv5(`sched:${ownerRunKey}:${key}`)

// store.ts
export type CommandRow = {
  id: string; entity: string; status: CommandStatus; createdAt: number;
  runAt?: number | null; availableAt?: number | null; attempts: number; version?: string | null;
  deadlineAt?: number | null; cancelRequested?: boolean | null; phase?: string | null;
  args: Record<string, unknown>;                         // valores dos args (links como id)
  uniqueValue?: string | null;
};
export type StepRow = { id: string; runKey: string; owner: string; name: string; output: unknown; createdAt: number;
  outcome?: { status: "done" | "failed" | "cancelled"; result?: unknown; errorCode?: string } };
export type EngineOp =
  | { op: "createStep"; row: StepRow }
  | { op: "updateCommand"; entity: string; id: string; data: Partial<CommandRow> & Record<string, unknown> } // sempre upsert:false
  | { op: "createCommand"; entity: string; id: string; data: Record<string, unknown> } // agendamentos
  | { op: "business"; chunk: unknown };                  // chunk do Instant, opaco ao motor
export class StoreExistsError extends Error {}           // "Creating entities that exist"
export class StoreMissingError extends Error {}          // "Updating entities that don't exist"
export class StoreUniqueError extends Error {}           // record-not-unique
export class StoreRejectedError extends Error {}         // outro 4xx (permissão, validação)
export class StoreTransientError extends Error {}        // rede, timeout, 5xx, 408, 429
export interface Store {
  transact(ops: EngineOp[]): Promise<void>;              // atômico; lança só as classes acima
  loadCommand(entity: string, id: string): Promise<CommandRow | null>;
  listByStatus(entity: string, status: CommandStatus[], limit: number): Promise<CommandRow[]>;
  listDue(entity: string, until: number, limit: number): Promise<CommandRow[]>; // scheduled|running com (runAt|availableAt) <= until, ordenado asc
  listSteps(runKey: string): Promise<StepRow[]>;
  getStep(id: string): Promise<StepRow | null>;
  subscribePending(entity: string, onChange: (rows: CommandRow[]) => void): () => void;
  // crons e trava (Tarefa 7 e 6)
  getSchedule(name: string): Promise<ScheduleRow | null>;
  putSchedule(row: ScheduleRow): Promise<void>;
  loadCronRun(id: string): Promise<CronRunRow | null>;
  listDueCronRuns(until: number, limit: number): Promise<CronRunRow[]>;
  tryCreateLock(slot: string, now: number): Promise<boolean>;  // create com slot unique
  heartbeatLock(slot: string, now: number): Promise<void>;
  readLock(slot: string): Promise<{ heartbeatAt: number } | null>;
  releaseLock(slot: string): Promise<void>;
  now(): number;                                         // relógio injetável
}
// MemoryStore
export class MemoryStore implements Store {
  constructor(opts?: { now?: () => number });
  inject(fault: Fault): void;                            // falhas para testes
  businessLog: unknown[];                                // chunks "business" aplicados, em ordem
  commands: Map<string, CommandRow>;                     // chave `${entity}:${id}`
  steps: Map<string, StepRow>;
  seedCommand(row: CommandRow): void;
  deleteCommand(entity: string, id: string): void;       // simula exclusão pelo cliente
}
export type Fault =
  | { kind: "loseResponse"; when: (ops: EngineOp[]) => boolean }   // aplica e lança StoreTransientError
  | { kind: "transient"; times: number; on?: "transact" | "read" } // lança antes de aplicar
  | { kind: "rejectBusiness"; when: (chunk: unknown) => boolean; as: "missing" | "rejected" };
```

O `ScheduleRow`/`CronRunRow` estão definidos na Tarefa 7. Declare-os aqui como tipos com os campos da spec (seção 5.1) para o `Store` compilar.

- [ ] **Passo 1:** testes em `ids.test.ts`:
  - `uuidv5("a")` é estável entre chamadas e diferente de `uuidv5("b")`;
  - o formato casa `/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`;
  - `uuidv5("hello", "6ba7b810-9dad-11d1-80b4-00c04fd430c8")` (namespace DNS) é `"9342d47a-1bab-5709-9869-c840b2eac501"`;
  - `runKeyFor("sorteios","x",1)` difere de `runKeyFor("sorteios","x",2)` e de `runKeyFor("reaberturas","x",1)`.
- [ ] **Passo 2:** testes em `memory-store.test.ts`, com as mesmas recusas do servidor (Tarefa 1):
  - `createStep` de id existente lança `StoreExistsError` e nada mais da transação é aplicado;
  - `updateCommand` em command inexistente ou apagado lança `StoreMissingError` sem recriar;
  - `loseResponse` aplica e lança `StoreTransientError`;
  - `transient` com `times: 2` lança duas vezes e depois funciona;
  - `listDue` ordena por `runAt ?? availableAt`;
  - `subscribePending` é chamado de novo quando um command entra ou sai de `pending`.
- [ ] **Passo 3:** rodar `bun test src/engine` e confirmar que falham.
- [ ] **Passo 4:** implementar `ids.ts`, `store.ts` (tipos e erros) e `memory-store.ts`.
- [ ] **Passo 5:** rodar `bun test src/engine`. Esperado: PASS.
- [ ] **Passo 6:** commit: `feat(instant-commands): ids determinísticos, Store e MemoryStore`.

### Task 3: Histórico de passos e políticas de retry

**Arquivos:**
- Criar: `src/engine/history.ts`, `src/engine/retry.ts`.
- Teste: `src/engine/history.test.ts`, `src/engine/retry.test.ts`.

**Interfaces:**

```ts
// retry.ts
export type RetryPolicy = { maximumAttempts: number; initialInterval: string; backoffCoefficient: number; maximumInterval: string }; // 0 = ilimitado
export type RetryPreset = "padrao" | "longo";
export const RETRY_PRESETS: Record<RetryPreset, RetryPolicy>;   // valores das Restrições globais
export function resolveRetry(r?: RetryPreset | Partial<RetryPolicy>): RetryPolicy;
export function backoffMs(policy: RetryPolicy, attempt: number): number;   // attempt 1-based
export function parseDuration(s: string | number): number;                 // "1s" | "5m" | "7d" | "100ms" | ms
// history.ts
export class StepHistory {
  constructor(steps: StepRow[]);
  resolveName(base: string): string;          // 1ª vez: base; depois base:1, base:2 (como openworkflow/dist/worker/step-history.js)
  cached(name: string): StepRow | undefined;
  end(): StepRow | undefined;                 // o `$end`, se houver
}
```

- [ ] **Passo 1:** testes:
  - `backoffMs(RETRY_PRESETS.longo, 1) === 1000`, `(…, 7) === 60_000` (limitado);
  - `parseDuration("7d") === 604_800_000`, `parseDuration("100ms") === 100`;
  - `resolveRetry("padrao").maximumAttempts === 10`;
  - `resolveName("a")` três vezes dá `"a"`, `"a:1"`, `"a:2"`;
  - `cached("a:1")` devolve a linha persistida com esse nome;
  - `resolveName("$end")` lança (nome reservado).
- [ ] **Passo 2:** rodar `bun test src/engine` e confirmar que falham.
- [ ] **Passo 3:** implementar.
- [ ] **Passo 4:** rodar e confirmar PASS.
- [ ] **Passo 5:** commit: `feat(instant-commands): histórico de passos e retry`.

### Task 4: Executor I: replay, passos, `commit` e `done` com "uma vez só"

Leia a spec, seções 5.2 e 6.

**Arquivos:**
- Criar: `src/engine/executor.ts`, `src/engine/handler-def.ts`.
- Teste: `src/engine/executor.test.ts`.

**Interfaces:**

```ts
// handler-def.ts: forma interna que o admin (Tarefa 11) produz e o executor consome
export type StepFn = (s: StepCtx, ...args: any[]) => unknown | Promise<unknown>;
export type CommitResult = { [COMMIT]: "commit" | "done"; ops: unknown[]; output: unknown };
export type HandlerDef = {
  command: { name: string; entity: string; errors: Record<string, string>; uniqueAttr?: string;
             deadlineMs?: number; maxQueueAgeMs?: number | null };
  retry: RetryPolicy; queueBy?: string;
  steps: Record<string, StepFn>;
  run: (ctx: RunCtx, args: Record<string, unknown>) => Promise<unknown>;
  onFailure?: (f: FailureInfo) => unknown[] | Promise<unknown[]>;
  afterFailure?: (f: FailureInfo) => void | Promise<void>;
};
export type StepCtx = { db: unknown; command: CommandRow; done(ops: unknown[], result: unknown): CommitResult;
  commit(ops: unknown[], output: unknown): CommitResult; fail(code: string): never; progress(phase: string): void };
export type RunCtx = StepCtx & { steps: Record<string, (...a: any[]) => Promise<any>>;
  step(name: string, fn: StepFn, ...args: any[]): Promise<any>; sleep(d: string | number): Promise<void>;
  schedule: { after(when: string | number | Date, cmd: { entity: string; name: string }, args: Record<string, unknown>, o: { key: string }): unknown;
              cancel(cmd: { entity: string }, o: { key: string }): unknown } };
export type FailureInfo = { command: CommandRow; code: string; db: unknown };
export type CronDef = { name: string; schedule: string; timezone?: string; runOnStart?: boolean; retry: RetryPolicy;
  steps: Record<string, StepFn>; run: (ctx: Omit<RunCtx, "command" | "done" | "fail">) => Promise<unknown> };
// executor.ts
export type Outcome =
  | { kind: "done"; result: unknown } | { kind: "failed"; code: string } | { kind: "cancelled" }
  | { kind: "retry"; at: number; code: string } | { kind: "sleep"; until: number } | { kind: "gone" };
export async function execute(o: { store: Store; def: HandlerDef; row: CommandRow; db: unknown; now(): number;
  log(ev: string, f: Record<string, unknown>): void; devReplayTwice?: boolean }): Promise<Outcome>;
```

**Comportamento** (cada linha vira teste):
- **Início:** `loadCommand`. Se a linha não existe, `gone`. Se já está em status terminal (`done`, `failed`, `cancelled`, por exemplo uma irmã marcada `failed` por outro handler), `gone`, sem escrever nada. Senão, `updateCommand { status: "running", version, deadlineAt (só na 1ª vez: now + deadlineMs) }`; `StoreMissingError` dá `gone`.
- **Replay:** `listSteps(runKey)` monta o `StepHistory`. Um passo com cache devolve `output` sem executar. Se houver `$end`, reprojeta o desfecho na linha (`updateCommand`) e devolve o terminal guardado sem executar nada.
- **`s.commit`/`s.done`:**
  - um `transact`: `business` ops, `createStep(stepId(runKey, nome))`, uma guarda `updateCommand` (no `done`: `{ status: "done", result, finishedAt, phase: null }`; no `commit`: `{ attempts: row.attempts }`), e no `done` também `createStep($end, outcome)`;
  - mais de 500 operações: erro de definição com classe `CommitTooLargeError`, terminando `failed`/`UNEXPECTED` sem retry.
- **Tratamento dos erros do `transact` do passo:**
  - `StoreExistsError`: já aplicado; ler `getStep` e seguir com o `output` gravado;
  - `StoreMissingError`: `loadCommand`. Se o command sumiu, `gone`. Senão é erro do passo (retry);
  - `StoreTransientError`: `getStep(id)`. Se existe, aplicado. Senão, erro do passo (retry).
- **Saída de passo:** `JSON.parse(JSON.stringify(x))`, como o OpenWorkflow (`Date` vira string). `BigInt` ou função dão erro do passo (`NonJsonOutputError`).
- **`s.fail(code)`:** `code` precisa estar em `def.command.errors` (senão o código vira `UNEXPECTED` e o log registra `ic.unknown_error_code`). Vai direto ao terminal de falha (Tarefa 5), sem retry.
- **`ctx.step(nome, fn)`:** igual a `ctx.steps.x`, com nome explícito.
- **`progress`:** bufferiza. A fase vai junto no próximo `commit`/`done`, ou sozinha (`updateCommand { phase }`) depois de 300 ms sem commit. Depois do terminal, o buffer é descartado.
- **Determinismo:** com `devReplayTwice: true`, depois de terminar o executor roda o `run` de novo só em modo replay e falha alto (`NonDeterminismError` no log) se algum passo novo tentar executar.

- [ ] **Passo 1:** escrever os testes com `MemoryStore` e um `HandlerDef` de exemplo (`carregar` → `gravar` com `done`):
  - caminho feliz: `businessLog` com 1 chunk, linha `done`, steps `carregar`, `gravar` e `$end`;
  - `loseResponse` no `gravar`: o terminal é `done`, e `businessLog` tem o chunk **uma** vez;
  - dois `execute` concorrentes sobre o mesmo command: `businessLog` com o chunk uma vez, os dois `Outcome` `done`;
  - command apagado antes do `done`: `gone`, `businessLog` vazio, nenhuma linha recriada;
  - command já `failed` antes de começar (marcado por outro handler): `gone`, status continua `failed`, `run` nunca chamado;
  - `rejectBusiness` com `missing` e o command existente: o resultado é `retry`;
  - replay depois de queda entre `carregar` e `gravar`: `carregar` não executa de novo (contador da função = 1);
  - **(Foco 1)** três quedas simuladas seguidas (lançar no meio do `gravar` antes do `transact`, chamando `execute` de novo a cada vez): na quarta, `done`, com `businessLog` contendo o chunk uma vez;
  - **(Foco 3)** passo devolvendo `{ d: new Date(0) }` faz o próximo passo receber `{ d: "1970-01-01T00:00:00.000Z" }`; devolvendo `{ n: 1n }` dá `retry` com `code: "UNEXPECTED"` e nenhuma string de exceção em `commands`/`steps`;
  - 501 operações num `done` dão `failed`/`UNEXPECTED` sem `retry`;
  - `progress("a")` seguido de `done` em menos de 300 ms dá uma única escrita, contendo `phase: null` (ou a fase, se pedida no próprio `done`).
- [ ] **Passo 2:** rodar `bun test src/engine/executor.test.ts` e confirmar que falham.
- [ ] **Passo 3:** implementar `execute` (sem terminal de falha, retry e sleep; esses são a Tarefa 5).
- [ ] **Passo 4:** rodar e confirmar PASS.
- [ ] **Passo 5:** commit: `feat(instant-commands): executor com replay e passos uma vez só`.

### Task 5: Executor II: falha, retry, prazo, sleep, cancelamento e agendamento

**Arquivos:**
- Modificar: `src/engine/executor.ts`.
- Teste: `src/engine/executor-falhas.test.ts`.

**Interfaces:**
- Consome: Tarefas 2 a 4.
- Produz: os mesmos `Outcome`; nenhuma API pública nova.

**Comportamento:**
- **Erro de passo** (exceção que não é `fail`): `attempts + 1`. Se `attempts < maximumAttempts` (ou ilimitado) e `now + backoff < deadlineAt`: `updateCommand { attempts, availableAt: now + backoffMs, errorCode: "UNEXPECTED" }` e `Outcome retry`. Senão, terminal de falha `UNEXPECTED`.
- **Terminal de falha:** um `transact` com:
  - `updateCommand { status: "failed", errorCode, error: errors[code] ?? defaultErrorMessage, finishedAt, phase: null }`;
  - se houver `uniqueAttr`, `updateCommand { [uniqueAttr]: `${valor}:erro:${id}` }`, mesclado no mesmo update;
  - `business` com os chunks do `onFailure`;
  - `createStep($end, { status: "failed", errorCode })`.

  `StoreExistsError` no `$end` significa que já havia terminal: reprojetar. Depois do terminal, `afterFailure` em melhor esforço (exceção vira log `ic.after_failure_error` com a classe).
- **Prazo:** `deadlineAt` vencido ao iniciar ou entre passos dá falha `EXPIRED`. Antes do início, `createdAt` (ou `runAt`) mais velho que `maxQueueAgeMs` também dá `EXPIRED`, sem executar o `run`.
- **`ctx.sleep(d)`:** `createStep(nome, { output: { until } })` mais `updateCommand { availableAt: until }`, e `Outcome sleep`. No replay depois de `until`, segue.
- **Cancelamento:** `cancelRequested === true` ao iniciar ou entre passos dá terminal `cancelled` (`$end` com `status: "cancelled"`, linha `cancelled`).
- **`ctx.schedule.after(...)`:** devolve `{ op: "createCommand", entity, id: scheduledId(runKey, key), data: { ...args como attrs/links, status: "scheduled", runAt, createdAt: now, attempts: 0 } }`. Repetir dá `StoreExistsError`, tratado como já aplicado.
- **`ctx.schedule.cancel(...)`:** `updateCommand { cancelRequested: true }` no id `scheduledId(runKey, key)`.
- **Erro transitório na leitura inicial ou no início:** `retry` com backoff, **sem** contar `attempts` do passo.

- [ ] **Passo 1:** testes:
  - erro em todo passo com preset de 3 tentativas: dois `retry`, com `availableAt` crescendo 1 s e 2 s, depois `failed`/`UNEXPECTED`, mensagem `defaultErrorMessage`;
  - `fail("GRUPO_ENCERRADO")`: `failed` na primeira, `error` igual ao texto do `errors`, `chave` renomeada para `"g1:2:erro:<id>"`, e `onFailure` aplicado na mesma transação (um item no `businessLog`);
  - `done` e `failed` concorrentes: um vence, e a linha termina coerente com o `$end`;
  - `deadlineMs` de 1 s com o relógio avançado 2 s entre passos: `failed`/`EXPIRED`;
  - `maxQueueAgeMs` de 1 h e `createdAt` de 2 h atrás: `failed`/`EXPIRED` com o `run` nunca chamado;
  - `sleep("1h")`: `Outcome sleep` com `until = now + 3_600_000`; avançar o relógio e reexecutar: o passo depois do sleep roda;
  - `cancelRequested` entre passos: `cancelled`, e o segundo passo não roda;
  - `schedule.after` dentro de um `done` cria o command `scheduled` uma vez, mesmo com `loseResponse`;
  - **(Foco 2)** `transient` com `times: 5` na leitura inicial: cinco `retry` sem incrementar `attempts`, depois `done`; `transient` em `transact` de passo: `retry` com `errorCode: "UNEXPECTED"`, nenhum terminal enquanto houver tentativas.
- [ ] **Passo 2:** rodar `bun test src/engine` e confirmar que falham.
- [ ] **Passo 3:** implementar.
- [ ] **Passo 4:** rodar e confirmar PASS.
- [ ] **Passo 5:** commit: `feat(instant-commands): falha, retry, prazo, sleep e agendamento no executor`.

### Task 6: Escalonador, descoberta, trava e desligamento

Leia a spec, seções 5.3 e 5.4.

**Arquivos:**
- Criar: `src/engine/scheduler.ts`, `src/engine/discovery.ts`, `src/engine/lock.ts`.
- Teste: `src/engine/scheduler.test.ts`.

**Interfaces:**

```ts
export type WorkerOptions = { concurrency?: number; pollMs?: number; resubscribeMs?: number; drainMs?: number;
  lockSlot?: string; devReplayTwice?: boolean; log?: (ev: string, f: Record<string, unknown>) => void };
export class Scheduler {
  constructor(o: { store: Store; defs: Map<string, HandlerDef>; crons: CronDef[]; db: unknown; opts: WorkerOptions });
  start(): Promise<void>;   // trava, recuperação, assinaturas, consulta periódica, timers
  stop(): Promise<void>;    // para de pegar trabalho, espera até drainMs, solta a trava
  idle(): Promise<void>;    // só para testes: resolve quando não há nada em execução nem vencido
}
export async function acquireLock(store: Store, slot: string, o: { wait: boolean }): Promise<void>; // espera enquanto o heartbeat tiver menos de 30 s
```

**Comportamento:**
- **Trava:** `tryCreateLock`. Se falhar e a trava estiver velha (mais de 30 s), `releaseLock` e tenta de novo. Heartbeat a cada 10 s. Nada é processado sem a trava.
- **Recuperação ao subir:** `listByStatus(entity, ["running"])` de cada command vai para a fila.
- **Descoberta:**
  - `subscribePending` de cada entidade;
  - `listDue(entity, now + pollMs * 2)` a cada `pollMs`, que alimenta os timers;
  - reassinatura a cada `resubscribeMs`.

  Os timers usam `Math.min(at - now, MAX_TIMER_DELAY_MS)` e, ao disparar antes da hora, reprogramam.
- **Fila:**
  - no máximo `concurrency` execuções ao mesmo tempo;
  - um mesmo command nunca é executado duas vezes ao mesmo tempo;
  - com `queueBy`, commands com o mesmo valor de `args[queueBy]` (inclusive de entidades diferentes que declarem a mesma chave) rodam um de cada vez, na ordem de `createdAt`, sem bloquear outros escopos;
  - os `Outcome` `retry`/`sleep` reprogramam pelo `at`/`until`.
- **`stop()`:** para de aceitar trabalho, aguarda as execuções até `drainMs` e solta a trava. O que sobrar é retomado por replay no próximo boot.
- **Logs:** `ic.worker.started`, `ic.command.done|failed|cancelled|expired|gone`, `ic.worker.stopped`, só com ids, contagens e códigos.

- [ ] **Passo 1:** testes com `MemoryStore`, relógio falso e handlers de exemplo:
  - command `pending` semeado depois do `start` termina `done`;
  - `running` semeado antes do `start` é retomado;
  - concorrência 2 com cinco commands lentos nunca deixa mais de dois ao mesmo tempo (contador máximo = 2);
  - `queueBy: "grupo"`: sorteio e reabertura do mesmo grupo nunca se sobrepõem, e um terceiro command de outro grupo roda em paralelo;
  - segundo `Scheduler` com o mesmo `lockSlot` não processa nada enquanto o primeiro está vivo; assume depois de `stop()` do primeiro;
  - `stop()` com execução em andamento espera ela terminar (até `drainMs`);
  - command `scheduled` com `runAt = now + 1000` dispara depois de avançar 1000 ms, não antes;
  - **(Foco 4)** 50 commands `pending` (25 do grupo A, 25 de grupos únicos) com concorrência 2 e `queueBy`: todos `done`, nunca mais de dois simultâneos, nunca dois do grupo A simultâneos, e os de grupos únicos não esperam todos os do grupo A terminarem (algum deles termina antes do último do A);
  - **(Foco 5)** `runAt = now + 40 dias`: nenhum `setTimeout` com atraso maior que `MAX_TIMER_DELAY_MS`; avançar 39 dias não dispara; avançar até 40 dias dispara uma vez.
- [ ] **Passo 2:** rodar `bun test src/engine/scheduler.test.ts` e confirmar que falham.
- [ ] **Passo 3:** implementar.
- [ ] **Passo 4:** rodar e confirmar PASS.
- [ ] **Passo 5:** commit: `feat(instant-commands): escalonador, descoberta e trava de worker único`.

### Task 7: Crons

**Arquivos:**
- Criar: `src/engine/cron.ts`.
- Modificar: `src/engine/scheduler.ts`, `src/engine/memory-store.ts`.
- Teste: `src/engine/cron.test.ts`.
- Dependência: `bun add croner@<9.x mais recente, versão exata>` em `pacotes/instant-commands`.

**Interfaces:**

```ts
// CronDef já está declarado em handler-def.ts (Tarefa 4).
export type ScheduleRow = { name: string; schedule: string; timezone: string | null; nextRunAt: number; lastRunAt: number | null };
export type CronRunRow = { id: string; name: string; scheduledFor: number; status: "pending" | "running" | "done" | "failed";
  availableAt: number; attempts: number; errorCode: string | null; createdAt: number; finishedAt: number | null };
export function nextRun(schedule: string, timezone: string | undefined, after: number): number;  // via croner
```

**Comportamento:**
- **No `start`:** `putSchedule` de cada cron, com `nextRunAt = nextRun(...)` se não houver linha ou se o `schedule`/`timezone` mudou.
- **Quando `nextRunAt <= now`:** cria o run com `create` do id `cronRunId(name, nextRunAt)`. `StoreExistsError` significa que já foi criado. Depois atualiza o `nextRunAt`.
- **Atraso grande:** se o worker ficou parado, **um** run para o horário mais recente vencido, sem recuperar cada horário perdido.
- **`runOnStart`:** cria um run com `scheduledFor = start time` arredondado ao minuto.
- **Execução:** pelo mesmo executor, com o `runKey` igual ao id do run e o terminal em `icRuns`.

- [ ] **Passo 1:** testes:
  - `nextRun("0 4 * * *", "America/Sao_Paulo", Date.UTC(2026,10,28,6,0))` é `Date.UTC(2026,10,28,7,0)`;
  - reiniciar o `Scheduler` duas vezes no mesmo minuto não duplica o run (um só `CronRunRow`);
  - parado por três horas com cron de hora em hora: um único run ao voltar;
  - `runOnStart` roda uma vez por boot;
  - cron que lança termina `failed` depois das tentativas, e o próximo horário roda normalmente.
- [ ] **Passo 2:** rodar e confirmar que falham.
- [ ] **Passo 3:** implementar.
- [ ] **Passo 4:** rodar e confirmar PASS.
- [ ] **Passo 5:** commit: `feat(instant-commands): crons no motor próprio`.

### Task 8: `InstantStore` e suíte de contrato

**Arquivos:**
- Criar: `src/engine/instant-store.ts`.
- Criar: `src/engine/store-contract.ts`, que cobre também os métodos de trava (`tryCreateLock`/`readLock`/`heartbeatLock`/`releaseLock`) e de cron (`getSchedule`/`putSchedule`/`loadCronRun`/`listDueCronRuns`). É uma função `describeStoreContract(name, make: () => Promise<{ store: Store; seed(row: CommandRow): Promise<void>; remove(entity, id): Promise<void>; cleanup(): Promise<void> }>)` com os casos do Passo 2 da Tarefa 2 e os cenários essenciais das Tarefas 4 e 5 (caminho feliz, `loseResponse`, dois executores, command apagado, `fail` com `unique`).
- Teste: `src/engine/memory-store.contract.test.ts` (roda a suíte no `MemoryStore`) e `testes/v2/integracao/instant-store.test.ts` (no app `ic2`).
- Modificar: `testes/v2/app/schema.ts`, para usar `schema()` da Tarefa 9 assim que existir; até lá, entidades escritas à mão com os mesmos nomes e atributos de `engineEntities()`.

**Interfaces:**

```ts
export class InstantStore implements Store {
  constructor(db: InstantAdminDatabase<any>, o: { entities: string[]; uniqueAttrs: Record<string, string | undefined> });
}
export function classifyInstantError(e: unknown): Error; // mapeia para as classes Store*
```

**Mapeamento:**
- **Recusas:**
  - `InstantAPIError` 400 `validation-failed` com "Creating entities that exist" vira `StoreExistsError`;
  - com "Updating entities that don't exist" vira `StoreMissingError`;
  - `record-not-unique` vira `StoreUniqueError`;
  - outro 4xx (exceto 408 e 429) vira `StoreRejectedError`;
  - o resto vira `StoreTransientError`.
- **`EngineOp` para chunks:**
  - `createStep` vira `db.tx.icSteps[id].create(...)`;
  - `updateCommand` vira `db.tx[entity][id].update(data, { upsert: false })`;
  - `createCommand` vira `create(...)` com os links dos args;
  - `business` passa o chunk sem alteração.
- **Consultas:**
  - `listDue` usa `where` em `status` e `availableAt`/`runAt` com `$lte`, `order` asc e `limit`. Os atributos precisam ser `indexed()`, ver Tarefa 9;
  - `subscribePending` usa `db.subscribeQuery`, com a mesma lógica de reentrega da v1 (`src/worker/subscription.ts`).

- [ ] **Passo 1:** escrever a suíte de contrato e os dois arquivos que a rodam.
- [ ] **Passo 2:** `testes/v2/push-app-teste.sh`, depois `bun run test:one testes/v2/integracao/instant-store.test.ts`, e confirmar que falha.
- [ ] **Passo 3:** implementar o `InstantStore`.
- [ ] **Passo 4:** rodar as duas suítes. Esperado: PASS nas duas.
- [ ] **Passo 5:** commit: `feat(instant-commands): InstantStore e suíte de contrato`.

### Task 9: Declaração: `command()`, `schema()`, `perms()`, `unique`, `locks`

Leia a spec, seções 1, 3 e 4.

**Arquivos:**
- Criar:
  - `src/define/command.ts`;
  - `src/define/fields.ts`;
  - `src/define/unique.ts`;
  - `src/define/locks.ts`;
  - `src/define/schema.ts`;
  - `src/define/perms.ts`;
  - `src/define/types.ts`.
- Modificar: `src/schema.ts` (reexporta `schema`, `command`), `src/perms.ts` (reexporta `perms`, `semCommandAberto`), `src/index.ts` (reexporta os tipos novos).
- Teste:
  - `src/define/*.test.ts`;
  - `testes/v2/integracao/regras.test.ts`;
  - `testes/v2/tipos/define.ts`.
- Modificar: `testes/v2/app/schema.ts` e `perms.ts`. O app de teste passa a declarar `sortear` (links `grupo`, `rodada`, `unique`, `locks: "grupo"`, `errors`, `rejected`, `deadline: "10m"`) e `reabrir`, via `schema()`/`perms()`.
- Reaproveitar: `src/cel.ts` (`checkExpressions`) e a lógica de geração do `src/perms.ts` v1 (rate limit primeiro, `update`/`unlink` `"false"`, `link` só na criação).

**Interfaces:**

```ts
export function command<const S extends CommandSpecV2>(spec: S): CommandDecl<S>;
command.link: (target: string, o: { reverse: string; onDelete?: "cascade"; name?: string }) => LinkArg;
export type CommandSpecV2 = { entity: string; args: Record<string, DataAttrDef<any, any, any> | LinkArg>;
  unique?: { args: string[]; attr?: string }; locks?: string; bind?: Record<string, string>;
  allow: { create: string; view: string; delete?: string; link?: Record<string, string> };
  rateLimit?: unknown; result?: DataAttrDef<any, any, any> | StandardSchemaV1;
  errors?: Record<string, string>; rejected?: Partial<Record<"duplicate" | "rateLimited" | "denied" | "offline" | "invalid", string>>;
  defaultErrorMessage: string; deadline?: string; maxQueueAge?: string | null; name?: string };
export function schema<const D extends { entities: any; links?: any; rooms?: any; commands: Record<string, CommandDecl<any>> }>(d: D):
  InstantSchemaDef</* entidades do app + dos commands + engineEntities */> & { commands: D["commands"] };
export function engineEntities(): { icSteps: EntityDef; icRuns: EntityDef; icSchedules: EntityDef; icWorker: EntityDef };
export function perms<S extends { commands: Record<string, CommandDecl<any>> }>(schema: S, base: InstantRules<any>): InstantRules<any>;
export function uniqueValue(decl: CommandDecl<any>, args: Record<string, unknown>): string;   // "<id>:<int>"
export function semCommandAberto(decl: CommandDecl<any>, path: string): string;              // CEL
export const COMMAND_STATUS_V2: readonly ["pending", "scheduled", "running", "done", "failed", "cancelled"];
```

**Regras e validações** (cada uma vira teste):
- **Atributos padrão gerados:** `status` e `createdAt` `indexed()`, `availableAt` e `runAt` `indexed()`, mais `phase`, `result`, `errorCode`, `error`, `finishedAt`, `attempts`, `version`, `deadlineAt` e `cancelRequested`, todos opcionais exceto `status`, `createdAt` e `attempts`.
- **`icSteps`:** `runKey` `indexed()`, `owner`, `name`, `output` json, `outcome` json opcional, `createdAt` `indexed()`. Sem links.
- **`icRuns`:** campos do `CronRunRow`, com `status` e `availableAt` `indexed()`.
- **`icSchedules.name` e `icWorker.slot`:** `unique()`.
- **Regras das quatro entidades do motor:** `{ view: "false", create: "false", update: "false", delete: "false" }`.
- **`create` do command** = `rateLimit... && (<allow.create>) && <uniqueCheck> && data.status == 'pending' && data.attempts == 0` e campos do motor, `result`, `error`, `errorCode` e `phase` nulos. Se `garantias.json` registrar `requestTimeNoCel: true`, acrescentar `&& data.createdAt <= request.time + duration('60s') && data.createdAt >= request.time - duration('60s')`; o builder ajusta a sintaxe ao que passou na Tarefa 1.
- **`unique.args`:** só links ou `i.number()`. Outro tipo gera `CommandDefinitionError("unique.args: <arg> must be a link or an integer number")`.
- **`locks`:** precisa nomear um arg que seja link, e exige `deadline`.
- **`errors`:** códigos em `UPPER_SNAKE`; `UNEXPECTED`, `EXPIRED` e `CANCELLED` são reservados.

- [ ] **Passo 1:** testes unitários:
  - snapshot do `schema()` do app de teste: as entidades e atributos acima, e a instância com `constructor.name === "InstantSchemaDef"` e `.commands.sortear` definido;
  - snapshot do `perms()`;
  - `uniqueValue(sortear, { grupo: "g1", rodada: 2 }) === "g1:2"`;
  - `semCommandAberto(sortear, "grupo")` contém `'pending' in data.ref('grupo.sorteios.status')` e `'running'`;
  - cada validação acima lançando `CommandDefinitionError` com a mensagem esperada.
- [ ] **Passo 2:** testes de integração no app `ic2`, depois de `testes/v2/push-app-teste.sh`:
  - o organizador cria `sortear` com a chave certa (aceito);
  - chave errada é recusada;
  - `status: "running"` vindo do cliente é recusado;
  - `availableAt` preenchido pelo cliente é recusado;
  - segundo pedido da mesma rodada dá `record-not-unique`;
  - não membro não vê o command;
  - nenhum usuário lê `icSteps`;
  - uma regra de `participantes.create` com `semCommandAberto(sortear, "grupo")` recusa enquanto há sorteio `pending` e aceita depois do `done`.
- [ ] **Passo 3:** teste de tipos `define.ts`: `typeof schema.commands.sortear` expõe os args (`grupo: string`, `rodada: number`) e os códigos de `errors` como união literal.
- [ ] **Passo 4:** rodar `bun run test` e confirmar que falham.
- [ ] **Passo 5:** implementar.
- [ ] **Passo 6:** rodar `bun run test`. Esperado: PASS (inclusive a suíte v1, inalterada).
- [ ] **Passo 7:** commit: `feat(instant-commands): command(), schema(), perms(), unique e locks`.

### Task 10: Front: `commandStore` e adaptador Svelte

Leia a spec, seção 2.

**Arquivos:**
- Criar: `src/front/store.ts` (núcleo independente de framework), `src/front/svelte.svelte.ts` (adaptador com runes), `src/front/core.ts` (`init` para `@instantdb/core`).
- Modificar: `package.json` exports, com `"./svelte": "./src/front/svelte.svelte.ts"` e `"./core": "./src/front/core.ts"`.
- Teste: `src/front/store.test.ts` (unitário, com db falso), `testes/v2/integracao/front.test.ts` (`@instantdb/core` contra `ic2`), `testes/v2/tipos/front.ts`.

**Interfaces:**

```ts
export type Rejection = { code: "duplicate" | "rateLimited" | "denied" | "offline" | "invalid"; message: string };
export type CommandView<D> = { id: string | null; sending: boolean; rejected: Rejection | null;
  status: CommandStatus | null; phase: string | null; result: ResultOf<D> | null;
  error: { code: ErrorCodeOf<D> | "UNEXPECTED" | "EXPIRED"; message: string } | null;
  open: boolean; running: boolean; done: boolean; failed: boolean; canSend: boolean };
export function createCommandStore<D>(o: { core: InstantCoreDatabase<any>; decl: D;
  latest?: Record<string, string>; offline?: "reject" | "queue" }): {
  send(args: ArgsOf<D>): Promise<void>; subscribe(cb: (v: CommandView<D>) => void): () => void; destroy(): void };
// svelte
export function init<S extends InstantSchemaDef<any, any, any> & { commands: Record<string, CommandDecl<any>> }>(
  config: InstantConfig<S>): InstantSvelteDatabase<S> & {
  useCommand<N extends keyof S["commands"] & string>(name: N, o?: { latest?: Partial<ArgsOf<S["commands"][N]>>; offline?: "reject" | "queue" }):
    ((args: ArgsOf<S["commands"][N]>) => Promise<void>) & CommandView<S["commands"][N]> };
```

**Comportamento:**
- **`send`:**
  - valida a entrada (reaproveitar `validateInput` da v1 adaptado aos `args`);
  - recusa `invalid`;
  - offline (status de conexão do `core` diferente de `authenticated`) com `offline: "reject"` recusa `offline`;
  - calcula `uniqueValue` e faz `core.transact(tx[entity][id].create({...}).link({...}))`;
  - `sending` fica `true` até a resposta;
  - erros são mapeados: `record-not-unique` vira `duplicate`, `rate-limited` vira `rateLimited`, permissão vira `denied`, com a mensagem do `rejected` da declaração ou o padrão em inglês;
  - **nunca lança.**
- **Estado:** sem `latest`, segue o id enviado. Com `latest`, consulta `{ [entity]: { $: { where: { <arg>.id: valor }, order: { createdAt: "desc" }, limit: 1 } } }`, ou a ordenação alternativa decidida na Tarefa 1.
- **No adaptador Svelte:** `init` chama o `init` de `@instantdb/svelte` e, se `useCommand` já existir no `db`, lança `Error('instant-commands: "useCommand" already exists on db')`. O `useCommand` devolve uma função com getters reativos (`$state` alimentado pelo `subscribe` do núcleo, com limpeza via `$effect`/`onDestroy`).

- [ ] **Passo 1:** testes unitários do núcleo com db falso:
  - `send` de entrada inválida dá `rejected.code === "invalid"` sem `transact`;
  - db offline dá `"offline"`;
  - o `transact` rejeita com `{ body: { type: "record-not-unique" } }` e o estado fica `rejected = { code: "duplicate", message: "<texto do rejected.duplicate>" }`, com `sending` voltando a `false`;
  - `canSend` é `false` enquanto `sending` ou `open`.
- [ ] **Passo 2:** integração no `ic2`: o organizador (core com token do usuário de teste) faz `send` de `sortear`, o estado passa por `pending`, e o `latest` em um segundo store vê o mesmo id; segundo `send` da mesma rodada dá `duplicate`.
- [ ] **Passo 3:** tipos (`front.ts`):
  - `db.useCommand("sortear")` aceita `{ grupo, rodada }` e recusa `{ rodada: "x" }` (`@ts-expect-error`);
  - `.result.pares` é `number`;
  - `.error.code` é a união de códigos;
  - `db.useQuery` continua com os tipos do SDK.
- [ ] **Passo 4:** rodar `bun run test` e confirmar que falham.
- [ ] **Passo 5:** implementar.
- [ ] **Passo 6:** rodar `bun run test` e confirmar PASS.
- [ ] **Passo 7:** commit: `feat(instant-commands): useCommand e commandStore no front`.

### Task 11: Worker: `init` do admin, `handler()` e `startWorker`

Leia a spec, seção 6.

**Arquivos:**
- Criar: `src/admin/init.ts`, `src/admin/handler.ts`, `src/admin/index.ts`.
- Modificar: `package.json` exports, com `"./admin": "./src/admin/index.ts"`.
- Teste: `testes/v2/integracao/worker.test.ts`, `testes/v2/tipos/handler.ts`.

**Interfaces:**

```ts
export function handler<D extends CommandDecl<any>, St extends Record<string, StepFnFor<D>>>(decl: D, o: {
  retry?: RetryPreset | Partial<RetryPolicy>; queue?: { by: keyof ArgsOf<D> & string }; steps: St;
  run(ctx: RunCtxFor<D, St>, args: ArgsOf<D>): Promise<ResultOf<D> | CommitResult | void>;
  onFailure?: (f: FailureInfoFor<D>) => unknown[] | Promise<unknown[]>; afterFailure?: (f: FailureInfoFor<D>) => void | Promise<void> }): HandlerDef;
export type Passo<D> = StepCtxFor<D>;   // s.db (admin tipado), s.command, s.done, s.commit, s.fail(code: ErrorCodeOf<D>), s.progress
export function cron(o: { name: string; schedule: string; timezone?: string; runOnStart?: boolean;
  retry?: RetryPreset | Partial<RetryPolicy>; steps?: Record<string, StepFn>; run(ctx: CronCtx): Promise<unknown> }): CronDef;
export { commit, done } // helpers avulsos equivalentes a s.commit / s.done, para funções de passo fora do ctx
export function init<S extends InstantSchemaDef<any, any, any> & { commands: Record<string, CommandDecl<any>> }>(
  config: AdminConfig<S>): InstantAdminDatabase<S> & {
  handle(def: HandlerDef): void; cron(def: CronDef): void;
  startWorker(o?: WorkerOptions): Promise<void>; stopWorker(): Promise<void> };
```

**Comportamento:**
- **`startWorker`:**
  - falha com `Error("instant-commands: no handler for command(s): <nomes>")` se algum command do schema não tiver `handle`;
  - cria o `InstantStore` e o `Scheduler` e liga `SIGTERM`/`SIGINT` a `stopWorker()`, seguido de `process.exit(0)` (sempre sai, mesmo se o `stop` lançar; a mesma lição do `parar()` atual);
  - `devReplayTwice` liga com `NODE_ENV !== "production"` ou com a opção explícita.
- **`stepsFor`:** `ctx.steps.<chave>(...args)` chama `fn(stepCtx, ...args)` como passo durável de nome `<chave>`.

- [ ] **Passo 1:** integração no `ic2`, com o app de teste e um worker em processo:
  - o organizador envia `sortear` pelo front core, e o worker termina `done` com `result.pares` e o grupo `sorteado`;
  - `fail("GRUPO_ENCERRADO")` chega ao front como `error.code === "GRUPO_ENCERRADO"` com a mensagem do `errors`, e a chave liberada permite reenviar a mesma rodada;
  - perda de resposta simulada (envolver o `InstantStore.transact` para lançar `StoreTransientError` depois de aplicar o `done`): resultado `done` com os pares gravados uma vez;
  - apagar o grupo durante um passo lento: o command some, nenhum `sorteios` recriado, worker sem erro;
  - `startWorker` sem handler de `reabrir` lança a mensagem acima.
- [ ] **Passo 2:** tipos (`handler.ts`):
  - `s.fail("NAO_EXISTE")` é erro de tipo;
  - `ctx.steps.carregar` exige os argumentos de `carregar` sem o primeiro (`s`);
  - o retorno do `run` precisa casar com `result`.
- [ ] **Passo 3:** rodar `bun run test` e confirmar que falham.
- [ ] **Passo 4:** implementar.
- [ ] **Passo 5:** rodar `bun run test` e confirmar PASS.
- [ ] **Passo 6:** commit: `feat(instant-commands): init do admin, handler() e startWorker`.

### Task 12: Utilitários de teste e README

**Arquivos:**
- Criar: `src/admin/testing.ts` (export `"./testing"`).
- Modificar: `README.md`. Nova seção principal "v2: commands in the schema" com o exemplo completo (schema, regras, handler, worker, front), garantias e limitações (seções 5.2 e 5.4 da spec: "pelo menos uma vez" fora de `commit`/`done`, dois workers, determinismo, dados nas saídas). A v1 passa para uma seção "v1 (legacy)".
- Teste: `testes/v2/tipos/readme.ts`, que compila o exemplo do README, e `src/admin/testing.test.ts`.

**Interfaces:**

```ts
export async function runCommand<D>(def: HandlerDef, args: ArgsOf<D>, o?: { store?: MemoryStore; db?: unknown;
  faults?: Fault[] }): Promise<{ outcome: Outcome; store: MemoryStore }>;
export function testCommand<S>(schema: S, handlers: HandlerDef[], db: InstantAdminDatabase<S>): {
  as(user: { db: unknown }): { send<N extends keyof S["commands"] & string>(name: N, args: ArgsOf<S["commands"][N]>): Promise<CommandView<S["commands"][N]>> } };
```

- [ ] **Passo 1:** testes:
  - `runCommand` do handler de exemplo dá `done`;
  - com `faults: [{ kind: "loseResponse", when: ... }]`, também `done`, com `businessLog.length === 1`;
  - `testCommand(...).as(org).send("sortear", ...)` no `ic2` resolve com `status === "done"`.
- [ ] **Passo 2:** rodar e confirmar que falham.
- [ ] **Passo 3:** implementar e escrever o README.
- [ ] **Passo 4:** rodar `bun run test`. Esperado: PASS, inclusive `tsc --noEmit` com o exemplo do README.
- [ ] **Passo 5:** commit: `feat(instant-commands): utilitários de teste e README da v2`.
