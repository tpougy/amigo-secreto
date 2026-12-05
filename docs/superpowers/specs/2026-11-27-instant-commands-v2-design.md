# instant-commands V2 (superada): experiência de desenvolvimento "à la Convex"

> **SUPERADO (V2), nunca implementado.** Esta V2 continuava sobre o OpenWorkflow e escolhia o modo de aviso por `IC_TRIGGER` / `WEBHOOK_URL` (assinatura ou webhook). A V2, o modo webhook e essa escolha foram superados pela **V3** (motor próprio, estado no Instant): [`2026-11-28-instant-commands-wrapper-motor-design.md`](2026-11-28-instant-commands-wrapper-motor-design.md). Não implemente a partir deste texto. Registro oficial das versões: `docs/README.md`, seção "Versões do instant-commands".

**Data:** 2026-11-27 · **Status:** V2, **superada pela V3** (`2026-11-28-instant-commands-wrapper-motor-design.md`); nunca implementada, não implementar · **Pacote:** `pacotes/instant-commands` · **Primeiro consumidor:** amigo-secreto

## Intenção

A v1 da `instant-commands` funciona em produção (corte de 2026-11-25), mas escrever e executar um command é desajeitado. O Thomaz quer que fique "mágico", perto do que o Convex oferece com functions e scheduled functions, **sem perder o que o Instant faz de melhor**: a escrita local otimista, as regras declarativas (CEL) e as telas reativas.

Hoje um command exige quatro lugares e muita cerimônia:

1. `ic.defineCommand(...)` em `pacotes/instant/commands.ts` (compartilhado);
2. `commandEntities`/`commandLinks` em `pacotes/instant/schema.ts`;
3. `mergePerms` em `pacotes/instant/perms.ts`;
4. `defineHandler(...)` em `worker/handlers/*.ts`, mais o registro manual em `createRunner` no `worker/main.ts`, que também monta à mão o OpenWorkflow, o db admin, os sinais e um `onEvent` global com um `if` por command.

E também:

- **O handler é verboso.** `step.run("nome", fn, db, command, ...)` tem nome manual, `version` manual, `ic.fail` precisa de import à parte e `command.complete()` vai dentro do `transact`.
- **O sorteio carrega uma "chave" feita à mão,** em três pontos:
  - o front calcula `` `${grupo.id}:${rodada}` ``;
  - a regra CEL `chaveCerta` confere o valor;
  - um `onFailure` (`liberarChave`) libera a chave na falha.
- **O progresso** passa por Instant Streams (`worker/nucleo/progresso.ts`), com um fallback na tela.
- **O front monta o estado do pedido** a partir das consultas do grupo (`PainelSorteio.svelte`).
- **Não há um `dev` que suba tudo,** e `app/.env.development` aponta para produção.

## Objetivos

- **Um command é um arquivo:** declaração, regras e handler juntos, como uma `mutation` do Convex.
- **Schema, regras, registro no worker e tipos do front saem de geração de código.** Ninguém escreve `commandEntities`, `mergePerms`, `createRunner` ou o `main.ts` à mão.
- **Handler enxuto:**
  - `ctx.step(fn, ...args)`, sem nome manual;
  - `ctx.fail`;
  - `ctx.progress`;
  - `ctx.later` (o agendamento, equivalente ao `runAfter`);
  - o retorno vira o `result`.
- **Reservas únicas declarativas** (`unique`). A biblioteca gera o atributo, a regra, o valor no cliente e a liberação na falha.
- **No front, um `useCommand` reativo:** chamar, ver status, fase, resultado e erro, inclusive depois de recarregar a página.
- **`ic dev`:** um comando que gera o código, sobe schema e regras para o app de **teste** a cada save e reinicia o worker.
- **`ic deploy <alvo>`:** a ordem do runbook do corte, automatizada e com conferências.
- **Os três commands e o schedule do amigo-secreto migrados** sem conversão de dados.

## Não objetivos

- **Levar o projeto ao modelo do Convex em que o front nunca escreve direto.** Decidido: **modelo misto**. Edições simples continuam como escrita direta do cliente, com regras CEL; commands só quando há regra que envolve várias entidades, efeito externo ou necessidade de servidor (sorteio, reabertura, exclusão de conta).
- **Mutations síncronas por RPC.** A latência atual (0,5–1,1 s) é aceitável no amigo-secreto.
- **Mais de um worker por projeto.** O modelo segue "um projeto = um app Instant = um worker".
- **`ctx.auth`/criador automático do command.** A autorização continua nas regras, via links (como `usuario`, `grupo.organizador`).
- **Compatibilidade com a API v1.** Há um consumidor só; a v2 substitui a v1. As funções de baixo nível (`sendCommand`, `subscribeCommand`, `waitForCommand`) continuam exportadas.

## Anti-objetivos (fracasso mesmo funcionando)

- **O bundle do front carregar código do worker,** ou seja, o `run` e os seus imports: admin SDK, segredo do sorteio, `node:*`.
- **Perder a resposta instantânea:** a linha `pending` do command precisa continuar aparecendo na hora, por escrita otimista do cliente.
- **Trocar regras declarativas por código.** As regras de criação continuam em CEL, avaliadas pelo Instant.
- **Mágica que esconde estado em lugar inesperado,** ou que muda nomes de workflow e de entidade sem aviso. O que vai para produção tem de ser previsível: os arquivos gerados são commitados e legíveis.
- **Duas APIs convivendo no projeto.**

## Restrições

- **Instant self-hosted 1.0.67, sem compare-and-set.** Não há transação de leitura e escrita; atributos `unique` são a única exclusão atômica.
- **OpenWorkflow 0.11.0 com SQLite** (`/data/ow.db`), versão fixada. A interface `Backend` (27 métodos, `dist/core/backend.d.ts`) é pública, mas de uma biblioteca 0.x.
- **Ambiente:**
  - Bun 1.4.5 nos workspaces;
  - SvelteKit e Svelte 5 no front (Cloudflare Workers, com build também pela Workers Builds a cada push na `main`);
  - worker no Dokku (`amigo-worker`).
- **Nenhum comando de shell pode citar `.env`** (um hook bloqueia). A CLI carrega o ambiente sozinha; o Bun carrega o `.env` da raiz.
- **Logs sem dado pessoal:** só ids, contagens e classes de erro (contrato de `worker/nucleo/log.ts`).
- **O TypeScript só estreita tipo depois de uma chamada `never`/`asserts`** se o nome chamado tiver tipo explícito. Foi por isso que a v1 exige `ic.fail` importado (README, "Known limitations").

## Abordagens consideradas

| | O que é | Por que sim / por que não |
|---|---|---|
| **A. Camada de experiência sobre o OpenWorkflow + SQLite** | Arquivo único, geração de código, `useCommand`, `ctx.*`, CLI; o motor fica como está | Entrega a maior parte da mágica rápido, sobre um motor já em produção. Os passos ficam fora do Instant. |
| **B. A mesma camada com estado no Instant** | Runs, passos e agendamentos como entidades do app | Painel = Instant, cancelar = `update`, acaba o `ow.db`. Custa mais e a confiabilidade passa a ser nossa. |
| B por fork do OpenWorkflow | Trocar o SQLite pelo Instant num fork | Desnecessário: o OpenWorkflow aceita um `Backend` plugável. |
| **B por `BackendInstant`** | Implementar a interface `Backend` com o Instant | Retry, replay, sleep, cron e prazos continuam sendo do OpenWorkflow; escrevemos só a tradução (~1000 linhas, como o backend SQLite deles). |
| Postgres do Instant direto | Usar transações do banco por baixo do Instant | Descartado: mexe nos internos do Instant, que não são API. |
| Convex self-hosted | Trocar de backend | Descartado: perde o local-first e as regras declarativas. |

**Escolhido:** em etapas. **Etapa A** agora, com a API final. **Etapa B** depois, com um `BackendInstant` plugado no lugar do SQLite, sem mudar nenhum handler. A etapa B só começa depois de a A estar em produção, e pode ser abandonada sem prejuízo.

## Etapa A: o design

### 1. O arquivo do command

Os commands moram em `pacotes/instant/commands/<nome>.ts`; a pasta é configurável (ver item 6). O exemplo é o sorteio de hoje reescrito:

```ts
import { command, v } from "instant-commands";
import { z } from "zod";
import { emAberto } from "../cel";

export const sorteio = command({
  name: "sorteio",                 // opcional; padrão = entity. O amigo-secreto mantém os nomes atuais
  entity: "sorteios",
  args: {
    grupo: v.link("grupos", { reverse: "sorteios", onDelete: "cascade" }),
    rodada: v.number(),
  },
  unique: ["grupo", "rodada"],     // um sorteio por grupo e rodada (ver item 2)
  bind: { ehOrganizador: "...", ehMembro: "...", rodadaValida: "...", /* ... */ },
  allow: {
    create: "ehOrganizador && rodadaValida && grupoNaoEncerrado && semReaberturaAberta",
    view: "ehMembro || ehOrganizador",
    delete: "ehOrganizador",
    link: { grupo: "auth.id in linkedData.ref('organizador.id')" },
  },
  rateLimit: "5/hora",             // açúcar para o bucket do Instant; a forma completa continua aceita
  result: z.object({ pares: z.number().int() }),
  retry: "longo",                  // presets: "padrao" | "longo" (= RETRY_PASSO_PADRAO de hoje) | objeto
  defaultErrorMessage: "Não foi possível concluir o sorteio. Tente de novo.",

  async run(ctx, { grupo, rodada }) {
    const carga = await ctx.step(carregar, ctx.db, ctx.command.id);
    if ("ignorado" in carga) return;
    if (!rodadaValida(...)) return ctx.fail("Rodada inválida");
    ctx.progress("sorteando");
    const { pares } = await ctx.step(gravarPares, ctx.db, ctx.command, carga);
    ctx.progress("pronto");
    return { pares };              // vira `result`; a biblioteca grava `done` se o handler não chamou `ctx.complete`
  },

  afterFailure(ctx) { /* efeitos colaterais, uma vez por command `failed` (substitui o if no onEvent) */ },
});
```

**`args` substitui `fields` e `links`:**
- **`v.number()`, `v.string()`, `v.boolean()`, `v.json<T>()`:** viram atributos, com os mesmos builders `i.*` por baixo.
- **`v.link(entidade, { reverse, onDelete?, label? })`:** vira o link do Instant (`forward.on = entity`, `has: "one"`, `forward.label` = nome do arg, `reverse.label` = `reverse`). O nome do link no schema é gerado de forma determinística: `<entity><Arg>`, por exemplo `sorteiosGrupo`. **Atenção:** os links atuais do amigo-secreto têm outros nomes (`sorteioGrupo`, `reaberturaGrupo`, `pedidoExclusaoUsuario`). `v.link` aceita `{ name }` para manter esses nomes e evitar a troca de link no schema de produção.
- **Validação na carga do módulo:** as mesmas regras da v1 (nomes reservados, CEL com identificadores desconhecidos etc.), com `CommandDefinitionError`.

**Handler (`run`):**
- **`ctx.db`:** o admin tipado com o schema do app.
- **`ctx.command`:** os campos, `id` e `complete(result)`. `complete` devolve o chunk para pôr no mesmo `transact` da escrita de negócio, como hoje.
- **O segundo parâmetro:** os `args` já tipados, por conveniência (os ids dos links são strings).
- **`ctx.step(fn, ...args)`:** o passo durável.
  - O nome automático é `fn.name`; repetições na mesma execução viram `fn.name#2`, `#3`.
  - Uma função anônima ou sem nome é erro em tempo de execução, com mensagem clara; para esses casos existe `ctx.step("nome", fn, ...args)`.
  - Os `args` são checados contra os parâmetros de `fn`, como na v1.
- **`ctx.fail(msg)`:** devolve `never`. Como o `ctx` do `run` é tipado por contexto, a narrowing depois de `ctx.fail(...)` solto **provavelmente não funciona**. A forma documentada é `return ctx.fail(...)`. O builder verifica; se `ctx.fail` solto estreitar, ótimo. `ic.fail` importado continua existindo.
- **`ctx.progress(fase)`:** grava o atributo padrão `phase` na própria linha do command (escrita admin, em melhor esforço, sem lançar). Substitui os Instant Streams. Assim a fase é reativa, sobrevive a recarregar a página e não precisa de fallback. *Decisão minha:* uma escrita por fase é barata e simplifica muito o front.
- **`ctx.later(quando, command, args)`:** devolve um chunk de transação que cria outro command com status `scheduled` e `runAt`. Fica atômico com o resto do `transact`, como o `runAfter` do Convex. `quando` aceita ms, `"7d"`/`"1h"` ou `Date`.
- **`ctx.cancel(command, id)`:** devolve um chunk que marca um command `scheduled` ou `pending` como `cancelled`.

**Opções que continuam da v1:** `version` (opcional, padrão `"1"`; mudar quando os passos mudam de forma incompatível) e `onFailure` (chunks na mesma transação do `failed`). `afterFailure` é novo: recebe `{ db, commandId, error }` e roda uma vez por `command.failed`, em melhor esforço; exceções são engolidas e logadas.

**Atributos padrão da entidade:**
- `status`, que ganha `scheduled` e `cancelled`;
- `error`, `result`, `attempts`, `createdAt`, `finishedAt`;
- novos: `phase` e `runAt`;
- `unique` (ver item 2).

**Status "aberto" continua sendo `pending || running`.** Um command `scheduled` **não** é aberto, para que um lembrete agendado para daqui a 7 dias não trave as regras cruzadas (`emAberto`). Se um dia uma regra precisar contá-lo, ela olha `scheduled` explicitamente.

### 2. Reservas únicas (`unique`)

`unique: ["grupo", "rodada"]` (uma lista de args) faz quatro coisas:

1. **Gera o atributo `unique: i.string().unique()`,** na mesma forma da `chave` de hoje, sem `.indexed()`. O nome é fixo, mas o amigo-secreto usa `uniqueAttr: "chave"` para não mudar o schema de produção.
2. **Calcula o valor no cliente:** `sendCommand` monta `<valor1>:<valor2>`, usando o id para links e `String(int)` para números.
3. **Gera a regra que confere o valor no `create`,** a mesma de hoje (`chaveCerta`):
   - **link:** `data.ref('<arg>.id')[0]`, junto com `size(...) == 1`;
   - **número:** `string(int(data.<arg>))`;
   - **string:** `data.<arg>`.
4. **Gera um `onFailure` embutido** que renomeia para `<valor>:erro:<id>`, no formato de hoje. Ele roda antes do `onFailure` do usuário, que continua permitido.

Com isso somem do amigo-secreto:
- o cálculo da chave no `PainelSorteio`;
- o `bind.chaveCerta`;
- o `liberarChave`.

### 3. Agendamentos e crons

- **`ctx.later` e status `scheduled`:**
  - O worker vê a linha nova pela assinatura (ou webhook), como qualquer command.
  - Se `runAt > agora`, o run do OpenWorkflow começa com um `sleep` até `runAt` (passo interno `ic:wait`), depois grava `pending → running` e executa normalmente.
  - Se o command estiver `cancelled` ao acordar, o run termina sem efeito.
- **Regras:** a regra de `create` gerada para o cliente exige `data.status == 'pending' && data.runAt == null`. **O cliente nunca agenda;** só handlers e crons agendam, como admin.
- **`cron(name, expr, run)`** (renomeia `defineSchedule`): mora em `pacotes/instant/commands/crons.ts`, ou em qualquer arquivo da pasta que exporte `cron(...)`. A geração de código o põe só no registro do worker, nunca na `api` do front.
- **Os dois workflows "crus" do amigo-secreto viram `cron`:**
  - `definirLimpeza` / `limpar-historico`, que precisa do caminho do `ow.db`, recebido por `ctx.engine`;
  - `definirEstatisticas` / `atualizar-estatisticas`, com a execução imediata no boot como opção do cron: `runOnStart: true`.
- **Os nomes dos crons não mudam,** para que o agendamento já gravado no `ow.db` continue valendo.

### 4. Geração de código (`ic codegen`)

Ela lê a pasta de commands e gera, em `pacotes/instant/_generated/`, arquivos **commitados** (como o `_generated` do Convex). Assim a Workers Builds da Cloudflare e o Docker do worker funcionam sem passo de geração.

| Arquivo | Conteúdo | Quem importa |
|---|---|---|
| `api.ts` | Uma referência por command: os metadados de cliente (entity, args, unique, nome) como literal de dados, tipada por `import type` do módulo do command. **Não tem import de runtime do arquivo do command.** | o front (`useCommand`, `sendCommand`) |
| `server.ts` | Imports reais de todos os commands e crons, num registro único | o worker (`serve`) |
| `schema.ts` | Entidades e links gerados, para espalhar no `i.schema` do app | `pacotes/instant/schema.ts` |
| `perms.ts` | As regras geradas (o equivalente ao `mergePerms`), para combinar com as regras do app | `pacotes/instant/perms.ts` |

**É assim que o código do worker fica fora do front:** o front só importa `_generated/api.ts`, e o `import type` é apagado na compilação. É o mesmo truque das referências de função do Convex.

**Como funciona:** o gerador roda no Bun, importa os módulos, lê as declarações já validadas e serializa como literal o que o cliente precisa:
- nomes;
- tipos dos args (para validar a entrada);
- `unique`;
- a entity.

O `result` com Standard Schema (zod) não é serializável. No cliente, ele vira só tipo, e a validação em tempo de execução do `result` fica apenas no worker. *Decisão minha:* na v1 o cliente validava o `result`; o worker já valida antes de gravar, então o ganho de validar de novo é pequeno.

**Quando roda:**
- O `ic dev` gera a cada save.
- O `ic deploy` e os testes falham se os arquivos gerados estiverem desatualizados, com uma conferência do tipo "gerar em memória e comparar".

### 5. Worker

O `worker/main.ts` fica assim:

```ts
import { serve } from "instant-commands/worker";
import registro from "@amigo/instant/_generated/server";
await serve(registro);
```

O `serve`:
- lê `INSTANT_APP_ID`, `INSTANT_ADMIN_TOKEN`, `INSTANT_API_URI`, `OW_DB` (padrão `/data/ow.db`) e `OW_CONCORRENCIA`;
- sai com log claro se faltar algum;
- cria o OpenWorkflow com SQLite e o runner;
- liga `SIGTERM`/`SIGINT`, com o comportamento atual do `parar()`, que sempre encerra o processo;
- loga eventos em JSON, só com ids e classes de erro.

O modo de aviso (assinatura ou webhook) vem de `IC_TRIGGER` / `WEBHOOK_URL`.

**Configuração própria do projeto** (o segredo do sorteio): o command declara `env: { segredo: env("SORTEIO_SEGREDO", validarSegredo) }` e lê `ctx.env.segredo`. A validação acontece no `serve`, antes de subir o runner, e **nunca na carga do módulo**. Sem a variável, o boot falha com log claro, como hoje.

**Os módulos dos commands carregam sem env e sem segredo.** O gerador, a conferência de arquivos atualizados e os testes importam todos eles. Os arquivos gerados `schema.ts`, `perms.ts` e `api.ts` são **literais de dados**, sem import de runtime dos commands. Assim o `mcp` e o front, que importam o schema, não puxam código do worker, o admin SDK nem a exigência de segredo. Só `server.ts` importa os commands de verdade.

**Serialização por chave (`serializeBy`): fora da etapa A.** No OpenWorkflow, quem executa os runs é o polling dele. Serializar por grupo exigiria segurar o início dos runs no dispatcher, com uma estratégia de recuperação depois de reiniciar, e isso não entra no caminho crítico. A corrida sorteio × reabertura continua tratada como hoje: regras cruzadas e releitura nos passos. Reavaliar na etapa B, em que o backend é nosso e tem o índice em memória.

### 6. Front: `useCommand`

Há um núcleo independente de framework (`instant-commands/client`: `commandStore`) e um adaptador para Svelte 5 (`instant-commands/svelte`):

```svelte
<script lang="ts">
  import { useCommand } from 'instant-commands/svelte';
  import { api } from '@amigo/instant/_generated/api';
  const sortear = useCommand(db, api.sorteio, { latest: { grupo: grupo.id } });
</script>

<button onclick={() => sortear({ grupo: grupo.id, rodada })} disabled={sortear.open}>Sortear</button>
{#if sortear.running}{sortear.phase}{/if}
{#if sortear.failed}{sortear.error}{/if}
```

- **Chamar** (`sortear(args)`): valida a entrada, calcula o `unique`, cria a linha `pending` (otimista) e devolve o id.
- **Estado reativo:**
  - `status`, `phase`, `result`, `error`, `id`;
  - os atalhos `open` (`pending || running`), `running`, `done` e `failed`.
- **`latest: { <arg>: valor }`:** o estado é o do command mais recente daquele escopo, por `createdAt`, numa consulta reativa. Assim o estado sobrevive a recarregar a página e aparece em outras abas. Sem `latest`, o estado é o do último command enviado por este `useCommand`.
- **Regras de tela continuam no app:** o que fazer quando o grupo está encerrado, refazer, etc. (`estadoPainel`, `motivoNaoSortear`).

### 7. CLI `ic`

O `ic` é um binário do pacote (`bunx ic`, ou um script `"ic"` na raiz), configurado por `ic.config.ts` na raiz do projeto:

```ts
export default defineConfig({
  commands: "pacotes/instant/commands",
  generated: "pacotes/instant/_generated",
  schema: "pacotes/instant/schema.ts",
  perms: "pacotes/instant/perms.ts",
  worker: "worker/main.ts",
  targets: {
    teste: { env: { INSTANT_APP_ID: "INSTANT_TESTE_APP_ID", /* mapeia nomes do .env */ } },
    prod: {
      env: { /* ... */ },
      deploy: [                       // passos do projeto, em ordem; `ic:` = embutidos
        { run: "ssh vps-mercurio dokku postgres:backup instant-db vps-mercurio-backups/postgres", confirm: true },
        "ic:push",                    // schema + regras, mostra o diff, pede confirmação
        "ic:push-check",              // repetir o push e exigir "sem diff"
        { run: "infra/dokku/deploy.sh amigo-worker" },
        { run: "infra/dokku/deploy.sh amigo-mcp" },
        { run: "infra/front.sh" },
      ],
    },
  },
});
```

**`ic dev`** (sempre contra o alvo `teste`):
- `codegen --watch`;
- push de schema e regras para o app de teste a cada mudança em commands, schema ou perms, com `instant-cli push --yes` por baixo, como o `infra/instant/instant-push.sh`;
- worker com `bun --watch`, apontado para o app de teste e um `ow.db` local (`.ic/ow.db`, no `.gitignore`);
- logs dos três multiplexados com prefixo;
- **opcional:** `--front` sobe o `vite dev` com as variáveis do app de teste. Isso corrige a armadilha de o `app/.env.development` apontar para produção.

**`ic deploy <alvo>`:**
1. confere que a geração está atualizada;
2. confere que o git está limpo;
3. executa os passos em ordem e para no primeiro erro.

- O `deploy` **não conhece branches nem faz merge.** Como cada push na `main` publica o front pela Workers Builds, o corte roda os passos a partir da branch de trabalho, e o merge acontece depois do e2e, como manda o runbook. O merge pode ser um passo `{ run: "git ..." }` da lista, se o projeto quiser.
- **Em `prod`, todo passo pede confirmação interativa** (padrão `confirm: true` por passo, desligável na configuração). Isso mantém o portão de "ok explícito antes de cada etapa" do runbook atual.

**`ic push <alvo>`** e **`ic codegen`** também existem sozinhos.

### 8. Testes

- **`runCommand(api.x, args, { db })`** (em `instant-commands/testing`): executa o `run` contra um db (o app de teste), com os passos em linha, sem OpenWorkflow. Devolve o estado final.
- **As suítes atuais dos handlers,** que chamam as funções dos passos direto, continuam valendo.
- **A suíte da biblioteca** cobre:
  - a geração (snapshot dos quatro arquivos para um conjunto de commands de exemplo);
  - o `unique`: regra gerada aceita e recusa no app de teste, e liberação na falha;
  - `scheduled` e `cancelled`;
  - o `useCommand` com `latest`.

### 9. Migração do amigo-secreto

- **Os três commands viram arquivos em `pacotes/instant/commands/`.** Eles mantêm `name`, `entity` e os nomes dos links (`v.link(..., { name })`). Só o `sorteio` usa `unique`, com `uniqueAttr: "chave"`; reabertura e exclusão de conta não ganham reserva. O push de schema em produção deve mostrar **só** os atributos novos (`phase`, `runAt`) e nenhuma remoção, e essa promessa vale acima de qualquer outra escolha do gerador. Isso é conferido no app de teste antes do corte.
- **Somem:**
  - `worker/commands.ts`, `worker/handlers/*` (o conteúdo vai para os arquivos dos commands; funções de passo grandes podem ficar em módulos auxiliares importados por eles);
  - `worker/nucleo/progresso.ts` e a regra `$streams`;
  - o `onEvent` com `if`s;
  - o cálculo da chave no front;
  - `subscribe`/stream no `PainelSorteio`.
- **`reprocessar-exclusoes`, `limpar-historico` e `atualizar-estatisticas` viram `cron`** com os mesmos nomes.
- **O corte** segue o roteiro de `docs/runbooks/corte-instant-commands.md`, agora executado por `ic deploy prod`.
  - Não há dado a converter.
  - Commands em andamento no momento do deploy recebem o tratamento atual: o worker novo marca `failed` os runs órfãos.

### Ordem sugerida de construção (o builder pode reordenar)

1. `command()` + `args`/`v.link` + `unique`, com geração de `schema.ts`/`perms.ts`. Validar no app de teste que o schema do amigo-secreto sai idêntico ao atual, mais `phase` e `runAt`.
2. `ctx.*` (step automático, fail, progress, later/cancel, `afterFailure`, `env`) e `serve`.
3. A geração de `api.ts`/`server.ts` e o `useCommand` para Svelte.
4. `ic dev`, `ic push`, `ic codegen`.
5. Migração do amigo-secreto e `ic deploy`.

## Etapa B (esboço; outro design quando chegar a hora)

- **`BackendInstant`:** implementa a interface `Backend` do OpenWorkflow 0.11.0 sobre entidades do app (`icRuns`, `icSteps`, `icSchedules`, `icSignals`) com `view/create/update/delete: "false"` para o cliente. É plugado em `serve` no lugar do SQLite, sem mudar nenhum handler.
- **Atomicidade:** o backend SQLite usa `BEGIN IMMEDIATE` para reservar runs. O nosso depende do worker único:
  - todas as operações do backend passam por um mutex em memória;
  - um índice em memória dos runs disponíveis é recarregado do Instant no boot, para o polling do OpenWorkflow não sair do processo.
- **Testes:** a suíte de backend do repositório do OpenWorkflow, portada e rodada contra o app de teste.
- **Ganhos:**
  - fim do `ow.db` e do volume;
  - runs e passos consultáveis no Instant (painel próprio ou explorer);
  - cancelar é um `update`.
- **Custos:**
  - +100–200 ms por command (2–3 escritas pela rede por passo);
  - a confiabilidade do armazenamento passa a ser nossa;
  - risco de a interface `Backend` mudar em versões novas.
- **Decisão de seguir ou parar** depois de a etapa A estar em produção.

## O que fica com o builder

- O nome exato dos presets de `retry` e o formato do açúcar de `rateLimit`.
- O formato dos logs do `ic dev`.
- Detalhes internos de como o gerador serializa os builders `i.*`. Se a introspecção dos builders for frágil, `v.*` pode guardar a descrição do tipo ao lado do builder.
- Se `ctx.fail` solto estreita o tipo (ver item 1). Documentar o que funcionar.
- Onde ficam as funções de passo grandes do sorteio: no próprio arquivo ou em módulo auxiliar.
