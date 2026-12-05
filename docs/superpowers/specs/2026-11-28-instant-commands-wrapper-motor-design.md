# instant-commands V3: wrapper dos SDKs do Instant + motor durável próprio

**Data:** 2026-11-28 (revisão 2, depois da revisão adversarial e do teste de existência) · **Status:** **V3, em vigor**: implementada e em produção desde 2026-11-28 (runbook `docs/runbooks/corte-instant-commands-motor.md`), publicada no npm como `instant-commands@0.1.0`. Supera a V1 (`2026-11-25-instant-commands-design.md`), a V2 e o modo webhook. Registro das versões: `docs/README.md` · **Pacote:** `pacotes/instant-commands` (mesmo pacote, nova API) · **Primeiro consumidor:** amigo-secreto · **Substitui:** a V2 (`2026-11-27-instant-commands-v2-design.md`) e a V1 (`2026-11-25-instant-commands-design.md`)

## Intenção

Escrever e executar um command deve ser "mágico", com uma experiência próxima de functions e scheduled functions do Convex. Há três condições:

- **O Instant é a única porta de entrada.** O front fala só com o Instant e não existe API pública própria.
- **Usar o SDK do Instant ao máximo.** O `db` continua sendo o do Instant, com métodos a mais.
- **Manter o que o Instant faz de melhor:** escrita local otimista, regras declarativas em CEL e telas reativas.

**Por que este caminho:**
- A pesquisa de 2026-11-27 mostrou que nem o Instant original nem a comunidade oferecem lógica no servidor além de "rota de API própria com o SDK admin", webhooks e `subscribeQuery`.
- O time original seguia na direção de eventos a partir do banco, com código fora do servidor do Instant, e falava em "pull-based workflows" (instantdb/instant#2618), sem chegar lá.
- O nosso modelo (pedido gravado no Instant, worker privado processando) segue essa linha.
- Usamos o fork comunitário instantdb-rust, que segue evoluindo; o encerramento do Instant original não é risco.

**O incômodo atual** (v1, em produção desde 2026-11-25):
- um command vive em quatro lugares: `defineCommand`, `commandEntities`/`commandLinks`, `mergePerms` e `defineHandler` + `createRunner`;
- o handler é verboso: `step.run("nome", ...)`, `version` manual, `ic.fail` importado, `command.complete()`;
- releituras defensivas e casos `{ ignorado }` em todo passo de escrita;
- a `chave` do sorteio é feita à mão em três pontos;
- o progresso passa por Instant Streams, com fallback;
- o front monta o estado do pedido à mão e traduz as exceções das regras;
- não há um "dev" que suba tudo;
- a execução durável depende de um segundo banco (`ow.db`, SQLite, fora do backup) e de um painel separado.

**A comparação etapa por etapa** entre hoje e o desejado está na página "Commands: antes e depois" (artifact publicado em 2026-11-28). Uma ressalva: a página é da revisão 1 deste design. As mudanças da revisão 2 (seções 4 e 5) tornam alguns trechos dela ainda mais curtos.

## Objetivos

1. **O `db` do Instant estendido, no front e no worker.**
   - O front importa `init` de `instant-commands/svelte` e recebe o mesmo objeto, com os mesmos tipos, mais `useCommand`.
   - O worker importa de `instant-commands/admin` e ganha `handle`, `cron` e `startWorker`.
2. **Commands declarados dentro do schema.** Os tipos fluem pelo schema, sem geração de código. Ficam dois lugares por command: a declaração (schema e regras) e o handler (worker).
3. **Um motor durável próprio, com estado no Instant,** no modelo do OpenWorkflow 0.11 (replay, memoização por nome, sleep como sinal, retry com backoff, crons). Ele substitui o OpenWorkflow e o `ow.db`.
4. **Escritas de negócio exatamente uma vez,** mesmo com resposta perdida, queda ou dois workers por engano, usando as guardas de existência do Instant (seção 5.2).
5. **Nenhum "fantasma":** o motor nunca recria um command apagado.
6. **Handler enxuto:**
   - passos declarados por chave;
   - `ctx.done` como terminal único;
   - `ctx.fail` com códigos tipados;
   - `ctx.progress`, `ctx.sleep`, `ctx.schedule`.
7. **Reservas únicas declarativas** (`unique`) e **travas declarativas** (`locks`), que impedem o cliente de mudar o que o command está usando.
8. **`useCommand` reativo que nunca lança:** status, fase, resultado, erro tipado e recusa tipada, inclusive depois de recarregar a página.
9. **Um `bun run dev` que sobe tudo contra um app Instant de desenvolvimento.**
10. **O amigo-secreto migrado:** três commands, três crons, e o fim do OpenWorkflow, do `ow.db` e do painel.

## Não objetivos

- **Fazer o front deixar de escrever direto nas entidades** (o modelo do Convex). Decidido: **modelo misto**. Escrita direta para edições simples, commands para regra entre várias entidades, efeito externo ou segredo.
- **Mutations síncronas por RPC,** que exigiriam um worker público.
- **Mais de um worker por projeto em operação normal.** O motor continua correto se dois rodarem por engano (seção 5.2), mas não distribui trabalho entre eles.
- **Do OpenWorkflow, ficam de fora:** workflows filhos, signals, passos em paralelo, rerun, OpenTelemetry e namespaces.
- **Ferramentas grandes:** geração de código, CLI própria e `deploy` automatizado.
- **Compatibilidade com a API v1.**
- **Para depois** (seção "Futuro"):
  - uma DSL tipada para as regras CEL com avaliação no cliente;
  - `ctx.snapshot`;
  - a camada otimista dos efeitos;
  - o modelo de diário de eventos (vários workers).

## Anti-objetivos (fracasso mesmo funcionando)

- **O `db` estendido perder qualquer tipagem ou comportamento do SDK original** (`useQuery`, `transact`, `auth`, `rooms`, `streams`).
- **O bundle do front carregar código do worker.**
- **Perder a resposta instantânea da linha `pending`.**
- **Trocar regras declarativas por código.**
- **Texto livre de exceção gravado no banco ou visível aos usuários.**
- **Um motor que não entendemos inteiro.**

## Restrições

- **Plataforma:**
  - servidor instantdb-rust self-hosted (commit fixado na VPS);
  - SDKs `@instantdb/core`, `@instantdb/svelte` e `@instantdb/admin` 1.0.67, considerados congelados;
  - transações atômicas com limite de 5 s.
- **O que o Instant garante para nós** (conferido no app de teste em 2026-11-28, pelo SDK admin, contra o instantdb-rust):

  | Operação | Resultado |
  |---|---|
  | `tx.x[id].create(...)` com id que já existe | Recusa (400, `validation-failed`, "Creating entities that exist") |
  | `tx.x[id].update(..., { upsert: false })` com id inexistente ou apagado | Recusa (400, `validation-failed`, "Updating entities that don't exist") |
  | Atributo `unique` duplicado | Recusa (400, `record-not-unique`) |

  - **Toda recusa derruba a transação inteira:** nenhuma das outras escritas é aplicada.
  - **Atenção (descoberto na Tarefa 8, 2026-11-28):** a recusa de `create` em id existente **não é atômica sob concorrência**. Duas transações simultâneas que criam o mesmo id passaram ambas em 9 de 10 tentativas. **A unicidade de atributo `unique` é atômica** (0 duplicatas em 10). Por isso toda guarda de "uma vez só" usa um atributo `key` `unique`, além do id determinístico.
  - **O `update` comum,** com upsert, continua **recriando** um registro apagado. É isso que causa o "fantasma".
  - **Não existe compare-and-set por valor** ("só grava se `status` for X"). Existe guarda de **existência**, e é ela que este design usa.
- **O push do instant-cli 1.0.67** exige que o default export do schema seja uma instância com `constructor.name === "InstantSchemaDef"`.
- **Ambiente:**
  - Bun 1.4.5;
  - SvelteKit e Svelte 5 na Cloudflare (build pela Workers Builds a cada push na `main`);
  - worker no Dokku (`amigo-worker`, hoje com deploy sem interrupção).
- **Nenhum comando de shell cita `.env`.**
- **Logs, saídas de passos e campos visíveis:** sem dado pessoal; só ids, contagens, códigos e classes de erro.
- **O OpenWorkflow é Apache-2.0.** Se copiarmos trechos de código, mantemos o aviso e a referência ao arquivo de origem.

## Abordagens consideradas

| Abordagem | Resultado |
|---|---|
| v2 com geração de código + CLI sobre o OpenWorkflow | **Descartada:** os tipos podem fluir pelo schema sem gerar código |
| Wrapper sobre o OpenWorkflow + SQLite | Dois bancos, passo e escrita não atômicos, painel separado |
| Wrapper + `BackendInstant` (o OpenWorkflow com armazenamento no Instant) | **Descartada:** o motor deles grava "passo concluído" fora do `transact` do handler |
| **Wrapper + motor próprio no modelo do OpenWorkflow, construídos juntos** | **Escolhida** (decisão do Thomaz) |
| Revisão 1: runs em `icRuns` separados do command, `commit()` sem guarda | **Corrigida na revisão 2.** A revisão adversarial achou: commit reaplicado quando a resposta se perde; `done` sobrescrito por `failed`; fantasmas; estado duplicado entre command e run |
| Modelo A da revisão: **o command é o run; passos só de inserção, com guardas de existência** | **Escolhida na revisão 2** |
| Modelo B da revisão: diário de eventos com `seq` único por command | **Adiada:** mais motor e mais linhas; só vale quando houver vários workers |
| Modelo C da revisão: uma entidade genérica `commands { type, args: json }` | **Rejeitada:** perde links tipados nas regras CEL, a cascata e o rate limit por tipo |
| Convex self-hosted / Postgres do Instant direto | **Descartadas** |

## Design

### 1. Schema e regras

```ts
// pacotes/instant/schema.ts
import { i } from "@instantdb/core";
import { schema, command } from "instant-commands/schema";

export default schema({
  entities: { grupos: i.entity({...}), participantes: i.entity({...}), /* ... */ },
  links: { /* ... */ },
  commands: {
    sorteio: command({
      entity: "sorteios",
      args: {
        grupo: command.link("grupos", { reverse: "sorteios", onDelete: "cascade", name: "sorteioGrupo" }),
        rodada: i.number(),
      },
      unique: { args: ["grupo", "rodada"], attr: "chave" },
      locks: "grupo",                       // ver item 4
      bind: { ehOrganizador: "...", ehMembro: "...", rodadaValida: "...", /* ... */ },
      allow: { create: "ehOrganizador && rodadaValida && ...", view: "ehMembro || ehOrganizador",
               delete: "ehOrganizador", link: { grupo: "auth.id in linkedData.ref('organizador.id')" } },
      rateLimit: { limits: [/* forma do Instant */] },
      result: i.json<{ pares: number }>(),
      errors: {                             // códigos de falha de negócio, com a mensagem que o usuário vê
        GRUPO_INEXISTENTE: "O grupo não existe mais.",
        GRUPO_ENCERRADO: "O grupo foi encerrado.",
        RODADA_INVALIDA: "Rodada inválida.",
      },
      rejected: {                           // mensagens para recusas do Instant ao criar o pedido
        duplicate: "Já existe um pedido de sorteio para esta rodada.",
        rateLimited: "Muitos pedidos de sorteio em pouco tempo. Tente de novo mais tarde.",
      },
      defaultErrorMessage: "Não foi possível concluir o sorteio. Tente de novo.",
      deadline: "10m",                      // contado do início da execução; obrigatório com `locks`
      maxQueueAge: "1h",                    // pedido que espera mais que isso para começar vira failed/EXPIRED
    }),
    reabertura: command({...}),
    "exclusao-conta": command({...}),
  },
});
```

**O que `schema()` faz:**
- Chama o `i.schema` original com as entidades e links do app, mais os gerados para os commands e o motor (seção 5).
- Faz `Object.assign(instancia, { commands })`. A instância continua sendo `InstantSchemaDef`, e o push funciona sem mudança.
- Valida as declarações na carga do módulo.
- **As mensagens (`errors`, `rejected`, `defaultErrorMessage`) ficam na declaração compartilhada,** porque o front as mostra. O worker usa só os códigos.

**`command()`:**
- **`args`:** builders `i.*` e `command.link(entidade, { reverse, onDelete?, name? })`.
- **`unique.args`:** só links e números inteiros, para a chave composta nunca ser ambígua.
- **`result`:** `i.json<T>()` dá só o tipo; um Standard Schema valida no worker.
- **`deadline`:** contado do **início da primeira execução**. É obrigatório quando há `locks`, para a trava nunca ficar presa, e opcional nos outros casos. As tentativas de retry param no prazo. A `exclusao-conta` não declara prazo, para manter os retries longos.
- **`maxQueueAge`** (padrão 1 h): tempo máximo entre o pedido (`createdAt`, ou `runAt` para um agendado) e o início. Um pedido mais velho que isso vira `failed`/`EXPIRED` sem executar, o que protege contra um clique offline que chega dias depois. A `exclusao-conta` declara `maxQueueAge: null`.

**Atributos padrão da entidade do command** (o command é também o run; ver seção 5.1):
- `status`: `pending | scheduled | running | done | failed | cancelled`;
- `phase`, `result`, `errorCode`, `error` (a mensagem do `errors`, nunca texto de exceção);
- `createdAt`, `finishedAt`;
- campos do motor: `runAt`, `availableAt`, `attempts`, `version`, `deadlineAt`, `cancelRequested`.

O status "aberto", usado pelas regras cruzadas, é `pending || running`. Sleep e backoff não mudam o status: o command segue `running`, com `availableAt` no futuro.

**Regras:** `perms(schema, regrasDoApp)` devolve as regras do app mais as geradas.
- **`create` do cliente** exige:
  - `status == 'pending'`;
  - campos do motor nulos ou 0;
  - `result`, `error` e `phase` nulos;
  - o `unique` conferido;
  - o rate limit;
  - `createdAt` próximo de `request.time`. O builder confere se o instantdb-rust expõe `request.time` no CEL; se não expuser, ver seção 2, `latest`.
- **`update`/`unlink`:** `"false"`.
- **Entidades do motor:** `"false"` para tudo.

### 2. Front: o `db` estendido

```ts
// app/src/lib/instant.ts: só o import muda
import { init } from "instant-commands/svelte";
export const db = init({ appId, apiURI, websocketURI, schema });
```

```svelte
<script lang="ts">
  const sortear = db.useCommand("sorteio", { latest: { grupo: grupo.id } });
</script>

<button onclick={() => sortear({ grupo: grupo.id, rodada: grupo.rodadaAtual + 1 })} disabled={!sortear.canSend}>
  Sortear
</button>
{#if sortear.rejected}<p>{sortear.rejected.message}</p>{/if}
{#if sortear.running}<p>{nomeFase[sortear.phase] ?? "Sorteando..."}</p>{/if}
{#if sortear.done}<p>{sortear.result.pares} pares sorteados!</p>{/if}
{#if sortear.failed}<p>{sortear.error.message}</p>{/if}
```

- **Implementação:** `Object.assign` sobre o `db` do `@instantdb/svelte`. Ele falha na inicialização se as chaves já existirem, e usa o próprio `db.useQuery` por baixo.
- **Chamar** (`sortear(args)`):
  - valida a entrada;
  - calcula o `unique`;
  - cria a linha com `tx.x[id].create(...)`, otimista;
  - **nunca lança.**
- **Estados:**
  - `sending`: até a confirmação do servidor. A linha otimista não "pisca" se for recusada.
  - **`rejected`:** `{ code, message }`, com `code` em `duplicate | rateLimited | denied | offline | invalid`. A mensagem vem do `rejected` da declaração ou de um texto padrão.
  - `status`, `phase`, `result`;
  - **`error`:** `{ code, message }`, com os códigos do `errors` mais `UNEXPECTED` e `EXPIRED`;
  - os atalhos `open`, `running`, `done`, `failed` e **`canSend`** (`!open && !sending`).
- **Offline:** por padrão, `sortear(...)` recusa com `rejected.code = "offline"` em vez de enfileirar um pedido que dispararia dias depois. Uma opção `{ offline: "queue" }` permite enfileirar. O worker também recusa pedidos mais velhos que o `maxQueueAge` (`EXPIRED`).
- **`latest: { arg: valor }`:** o command mais recente do escopo, por `createdAt` (garantido pela regra perto de `request.time`). Se o `request.time` não existir no instantdb-rust, ordena por `availableAt`/`attempts` gravados pelo worker e trata `createdAt` só como desempate. A decisão fica para o protótipo.
- **As funções de baixo nível** (`sendCommand`, `subscribeCommand`, `waitForCommand`) continuam exportadas para scripts e testes.

### 3. Reservas únicas (`unique`)

`unique: { args: ["grupo", "rodada"], attr: "chave" }`:

1. Gera `chave: i.string().unique()`, na forma atual de produção.
2. O `useCommand`/`sendCommand` calcula `<id>:<inteiro>`.
3. Gera a regra de conferência no `create`, o equivalente ao `chaveCerta` de hoje.
4. Na falha, o motor renomeia para `<valor>:erro:<id>` **na mesma transação do terminal**.
5. **A recusa por duplicidade** chega à tela como `rejected.code = "duplicate"`.

### 4. Travas (`locks`)

`locks: "grupo"` declara que, enquanto o command estiver aberto, o cliente não pode mudar o que o command usa naquele grupo.

- A biblioteca exporta um helper CEL: `semCommandAberto(schema.commands.sorteio, "<caminho até o grupo>")`. Ele gera algo como `!('pending' in data.ref('<caminho>.sorteios.status') || 'running' in ...)`.
- O app usa o helper nas próprias regras de `participantes`, `restricoes` e `grupos`. É a generalização do `semSorteioEmAndamento`, que o app já escreve à mão em `perms.ts`.
- **O `deadline` garante que uma trava nunca fica presa:** um command aberto há mais tempo que o prazo é encerrado pelo motor como `failed`/`EXPIRED`.
- **Efeito:** a falha "os participantes mudaram durante o sorteio" deixa de existir. O usuário recebe uma recusa clara ao tentar editar durante o sorteio, e o handler não precisa reler para se defender do cliente.

### 5. O motor

É o modelo do OpenWorkflow 0.11 (`worker/worker.js`, `worker/execution.js`, `worker/step-history.js`, `core/*`), traduzido para o Instant e reduzido ao escopo acima.

#### 5.1 Dados

**O command é o run.** O estado de execução de um command mora na própria linha do command. Não há tabela de runs para commands, e portanto não há estado duplicado.

| Entidade | Para quê | Campos | Ligações |
|---|---|---|---|
| (entidade de cada command, ex. `sorteios`) | o pedido **e** a execução | os da seção 1 | as do app |
| `icSteps` | passos **concluídos** e o terminal `$end`, só inserção | `runKey` (indexado), `owner` (`<entidade>:<id>`), `name`, `output` (json, só ids/contagens), `createdAt`; no `$end`, também o desfecho (`status`, `result`, `errorCode`) | **nenhuma** (ver abaixo) |
| `icRuns` | execuções de **cron** (não há command) | `name`, `scheduledFor`, `status`, `availableAt`, `attempts`, `errorCode`, `createdAt`, `finishedAt` | — |
| `icSchedules` | próxima execução de cada cron | `name` (unique), `schedule`, `timezone`, `nextRunAt`, `lastRunAt` | — |
| `icWorker` | trava de worker único (otimização) | `slot` (unique), `heartbeatAt` | — |

- **`runKey` identifica a "encarnação" do command:** `uuidv5(<entidade>:<id>:<createdAt>)`. Para um run de cron, é o próprio id do run, `uuidv5(<nome>:<scheduledFor>)`.
- **A guarda de um passo é o atributo `key: "<runKey>:<nomeDoPasso>"`, `unique`** (inclusive o terminal `$end`). A linha é criada com um id de entidade **aleatório**, porque, com o mesmo id, duas criações concorrentes se fundem e a unicidade não dispara (verificado na Tarefa 8). Ela é consultada pela `key`. O id lógico do passo (`uuidv5(key)`) é reconstruído na leitura. Uma recusa por `record-not-unique` na guarda é tratada como "já existe". `icRuns` mantém id determinístico com `key` = id do run: duas criações concorrentes se fundem numa linha, o que é inofensivo, porque a execução do cron é guardada pelo `$end`.
- **Um command recriado com o mesmo id** (só por manipulação deliberada, porque os ids do SDK são aleatórios) tem outro `createdAt`, portanto outro `runKey`, e começa do zero. Quem copiar também o `createdAt` só consegue travar o próprio pedido; isso fica documentado.
- **Tentativas que falharam não viram linhas,** só contadores (`attempts`) e o código da última falha. Assim não se grava texto de exceção. A exceção vai para o log, só com a classe.
- **Por que `icSteps` não tem link nem cascata:**
  - o instantdb-rust confere a regra `delete` de cada filho apagado em cascata (`docs/ideias.md`);
  - com `icSteps.delete: "false"`, o organizador deixaria de conseguir apagar o grupo depois de um sorteio;
  - abrir o `delete` ao cliente deixaria apagar as guardas de "uma vez só".

  Então os passos de um command apagado ficam órfãos e inofensivos (ninguém os lê, porque o `runKey` não volta a existir), e o `limpar-historico` apaga **todo** `icSteps` com mais de 30 dias. Como todo command com passos tem `deadline` ou termina por retries, 30 dias está muito além de qualquer execução. *Decisão minha.*
- **Escrita sem upsert:** toda escrita do motor na linha do command usa `update(..., { upsert: false })`. Se o command foi apagado, a transação inteira é recusada e nada é escrito. O motor trata isso como "command sumiu" e descarta a execução sem efeito. **Isso acaba com o fantasma.**

#### 5.2 Exatamente uma vez: passos de escrita e terminal

Um passo que escreve no Instant devolve **`ctx.done(chunks, result)`**, que é terminal, ou **`commit(chunks, output)`**, que é intermediário. O motor executa **um** `transact` com:

1. os `chunks` de negócio;
2. **`tx.icSteps[idAleatorio].create({ key, name, output })`**, a guarda de "uma vez só", com `key` `unique`;
3. **Sempre, em todo `commit` e `done`, uma guarda de existência do command:** um `update(command, ..., { upsert: false })`. No `done`, é a própria gravação `{ status: "done", result, finishedAt }`. No `commit`, é um campo do motor (por exemplo `phase`, se houver uma fase pendente, ou `attempts` com o mesmo valor). O builder confere se um `update` com o mesmo valor é aceito e validado pelo servidor; se não for, usa um campo de controle (`touchedAt`).
4. no caso do `ctx.done`, o registro do terminal (`icSteps` com o nome reservado `$end` e o desfecho), também via `create`.

O que cada desfecho significa:
- **O `transact` passou:** tudo foi aplicado de uma vez.
- **"Creating entities that exist":** aquele passo (ou o terminal) já foi aplicado antes, seja por resposta perdida, replay ou outro worker. O motor lê a saída gravada e segue, sem reaplicar.
- **"Updating entities that don't exist":** o erro não diz qual entidade faltou, então o motor **relê o command**.
  - Se o command sumiu: descarta sem efeito.
  - Se o command existe: foi uma escrita de negócio com `upsert: false` que encontrou uma entidade ausente. Isso conta como erro do passo: retry, e no fim `failed`/`UNEXPECTED`.
- **Erro de rede ou timeout:** o motor **consulta o `icSteps` pelo id** antes de decidir. Se existe, foi aplicado. Se não existe, entra em retry normal.
- **Terminal único:** o `$end` só pode ser criado uma vez. Por isso `failed` nunca sobrescreve `done` e vice-versa. **Nada roda depois do `ctx.done`.**
- **A fonte de verdade do desfecho é o `$end`.** O `status`/`result`/`errorCode` na linha do command são a projeção que a tela lê.
  - **No processo:** depois do terminal, o executor descarta qualquer escrita pendente daquele command (fase bufferizada, backoff). Assim o próprio worker nunca grava `running` depois de `done`.
  - **Entre processos** (dois workers por engano): uma escrita atrasada do outro worker ainda pode regravar `running`. Para isso existe o reparo: ao pegar um command `running`, inclusive pela consulta periódica, o motor procura o `$end` daquele `runKey` e, se ele existir, regrava na linha o desfecho guardado, sem executar nada.
  - Na anomalia de dois workers, a tela pode mostrar um status errado por até um ciclo da consulta periódica, mas nunca uma escrita de negócio duplicada. *Decisão minha.*

O que não fica protegido:
- **Passos sem `commit`** (só leitura, cálculo ou efeito externo) são memoizados por nome, como no OpenWorkflow: "pelo menos uma vez". Um efeito externo (e-mail, por exemplo) pode repetir em caso de queda, e isso fica documentado.
- **Um passo que chama `db.transact` por conta própria** também é "pelo menos uma vez".
- **Limite de tamanho:** um `commit`/`done` tem teto de operações (padrão 500). Acima disso é erro de definição, com mensagem clara, em vez de falhar por timeout em todo retry.

#### 5.3 Ciclo de vida

1. **Descobrir trabalho:**
   - Não há webhook nem modo de aviso configurável (o `trigger` da V1 e o `IC_TRIGGER`/`WEBHOOK_URL` da V2 foram superados). A descoberta é interna do motor.
   - O `startWorker` assina, por entidade de command, **só os `pending`**.
   - Commands `scheduled` e execuções com `availableAt` futuro (sleep, backoff) são achados por **consulta periódica** (a cada 30 s), ordenada por `availableAt`, que alimenta timers em memória. Os timers têm teto de espera, como o `MAX_TIMER_DELAY_MS` do OpenWorkflow.
   - **Reassinatura periódica** como rede de segurança, copiada do `resubscribeEveryMs` da v1.
2. **Ao subir:** todo command `running` volta para a fila (replay), e todo `pending` é pego normalmente. O corte a partir do OpenWorkflow se resolve sozinho por esse caminho.
3. **Executar:**
   - grava `status: "running"`, `version`, `deadlineAt` (sem upsert);
   - carrega os `icSteps` do command e monta o histórico;
   - roda o handler: passos concluídos devolvem a saída gravada, novos executam;
   - concorrência padrão 2, com um mesmo command nunca rodando duas vezes.
   - **Serialização por escopo:** `queue: { by: "grupo" }` no handler faz commands com o mesmo valor do arg, inclusive de tipos diferentes, executarem um de cada vez. É uma fila em memória, suficiente com worker único. Sorteio e reabertura usam `by: "grupo"`.
4. **Passo com erro:** incrementa `attempts`, grava o código da falha e `availableAt` com backoff (padrões e fórmula do OpenWorkflow). Com as tentativas esgotadas, vai para o terminal de falha.
5. **Terminal de falha:** numa transação, com `$end` via `create`, entram:
   - o command `failed` com `errorCode`/`error`;
   - a liberação do `unique`;
   - os chunks do `onFailure`.

   Depois roda o `afterFailure`, com efeitos em melhor esforço.
6. **Prazo:**
   - O `deadlineAt` é gravado no início da primeira execução (`início + deadline`). Passado esse momento, o motor encerra como `failed`/`EXPIRED`, o que também libera as `locks`.
   - Antes de começar, o motor confere o `maxQueueAge`.
   - Um command `scheduled` conta o `maxQueueAge` a partir do `runAt`.
7. **Versão:**
   - **Os passos não são apagados.** A memoização por nome reaproveita o que já foi concluído.
   - Se o código novo chamar passos numa ordem incompatível com o histórico, é erro de não determinismo: `failed`/`UNEXPECTED`, com log claro.
   - O campo `version` é informativo.
8. **Cancelamento:** `ctx.schedule.cancel(...)` ou o admin gravam `cancelRequested: true`, sem tocar no status. Ao pegar o command ou entre passos, o motor encerra como `cancelled`. Se o command já terminou, a marca é inofensiva.

#### 5.4 Worker único

- **No deploy:** `checks:disable` no `amigo-worker`. O container velho morre antes de o novo subir.
- **No `SIGTERM`:** o worker para de pegar trabalho, espera os commands em andamento (até 20 s), libera a trava e sai.
- **A trava `icWorker`** (`slot` unique, heartbeat) evita trabalho em dobro. Não é ela que garante a correção: isso fica com a seção 5.2. A janela na tomada de uma trava velha só gera trabalho repetido, nunca escrita duplicada.

#### 5.5 Abstração

O motor fala com o armazenamento por uma interface estreita, `Store` (no espírito do `Backend` do OpenWorkflow), com duas implementações:
- **`InstantStore`:** produção.
- **`MemoryStore`:** testes rápidos. Simula as mesmas recusas (`create` existente, `update` sem upsert em id ausente, `unique`) e permite injetar falhas.

### 6. Worker: o admin estendido e o handler

```ts
// worker/main.ts
import { init } from "instant-commands/admin";
import schema from "@amigo/instant";
import { sorteio } from "./handlers/sorteio";
import { reabertura } from "./handlers/reabertura";
import { exclusaoConta } from "./handlers/exclusaoConta";
import { limparHistorico, estatisticas, reprocessarExclusoes } from "./crons";

const db = init({ appId: env("INSTANT_APP_ID"), adminToken: env("INSTANT_ADMIN_TOKEN"), apiURI: env("INSTANT_API_URI"), schema });
db.handle(sorteio({ segredo: validarSegredo(env("SORTEIO_SEGREDO")) }));
db.handle(reabertura);
db.handle(exclusaoConta);
db.cron(limparHistorico);
db.cron(estatisticas);
db.cron(reprocessarExclusoes);
await db.startWorker();   // falha no boot se algum command do schema não tiver handler
```

```ts
// worker/handlers/sorteio.ts
import { handler } from "instant-commands/admin";
import schema from "@amigo/instant";

export const sorteio = ({ segredo }: { segredo: string }) =>
  handler(schema.commands.sorteio, {
    retry: "longo",
    queue: { by: "grupo" },
    steps: { carregar, gravarPares },                 // o nome do passo é a chave
    async run(ctx, { grupo, rodada }) {
      const carga = await ctx.steps.carregar(grupo, rodada);
      ctx.progress("sorteando");
      return ctx.steps.gravarPares(carga, segredo);   // devolve ctx.done(...)
    },
  });

async function carregar(s: Passo<"sorteio">, grupo: string, rodada: number) {
  const g = await lerGrupo(s.db, grupo);              // devolve só ids e números
  if (!g) return s.fail("GRUPO_INEXISTENTE");
  if (!rodadaValida(rodada, g)) return s.fail("RODADA_INVALIDA");
  return { grupoId: g.id, rodada, participantes: g.participanteIds, restricoes: g.restricaoIds, paresAntigos: g.parIds };
}

function gravarPares(s: Passo<"sorteio">, carga: Carga, segredo: string) {
  const pares = sortear(carga.participantes, carga.restricoes, seedDoSorteio(segredo, s.command.id));
  return s.done(
    [
      ...carga.paresAntigos.map((p) => s.db.tx.pares[p]!.delete()),
      ...pares.map((p) => s.db.tx.pares[lookup("chave", `${s.command.id}:${p.doador}`)]!
        .update({}).link({ sorteio: s.command.id, doador: p.doador, receptor: p.receptor })),
      s.db.tx.grupos[carga.grupoId]!.update({ status: "sorteado", rodadaAtual: carga.rodada }, { upsert: false }),
    ],
    { pares: pares.length },
  );
}
```

- **Sem releitura defensiva no `gravarPares`:**
  - os participantes não mudam (`locks`);
  - o grupo apagado derruba a transação (`upsert: false`);
  - repetir o passo é recusado (`create` do passo).
- **`handler(schema.commands.x, {...})`:** a referência é tipada, não uma string.
- **`steps: { ... }`:** o nome do passo é a chave do objeto, estável mesmo se a função for renomeada ou minificada. Para um passo pontual existe `ctx.step("nome", fn, ...args)`.
- **O contexto do passo** (`Passo<C>`) tem `db`, `command`, `done`, `commit`, `fail` e `progress`.
- **`fail(código)`:** só aceita os códigos do `errors` da declaração (tipado). Termina como `failed` sem retry; a forma documentada é `return s.fail(...)`.
- **`ctx.progress(fase)`:** grava `phase` (sem upsert). Para não gerar escritas inúteis em commands curtos, a fase é bufferizada: gravada junto do próximo `commit`/`done`, ou sozinha só se nada for gravado em 300 ms.
- **`ctx.sleep(duração)`:** sleep durável.
- **`ctx.schedule.after(quando, schema.commands.x, args, { key })`:** devolve um chunk que cria um command `scheduled` com `runAt` e id determinístico, `uuidv5(<dono>:<key>)`. Ele vai num `commit`/`done`, e repetir não duplica.
- **`ctx.schedule.cancel(schema.commands.x, { key })`:** devolve um chunk que marca `cancelRequested`.
- **Opções do handler:** `retry`, `queue`, `onFailure` (chunks na transação da falha) e `afterFailure` (efeitos).
- **Dados:** saídas de passo só com ids, contagens e códigos. Um passo que precisa de dados pessoais os lê dentro de si mesmo.
- **Determinismo:** como no OpenWorkflow, o código do `run` fora dos passos precisa dar o mesmo resultado no replay. No `bun run dev`, o motor roda cada command **duas vezes em replay** para pegar não determinismo cedo.
- **Crons:** `cron({ name, schedule, timezone?, runOnStart?, steps?, run(ctx) })`, com o mesmo contexto, sem `command`.

### 7. Desenvolvimento local

O `bun run dev` na raiz:
- faz o push de schema e regras para o app **`amigo-secreto-dev`** (novo, criado com `infra/instant/instant-apps.sh`), refeito quando `pacotes/instant/*` muda;
- roda o worker com `bun --watch`, com replay duplo ligado;
- roda o front (`vite dev`) contra esse app, corrigindo a armadilha de o `app/.env.development` apontar para produção;
- mostra os logs juntos.

O app de teste continua exclusivo das suítes. *Decisão minha.*

### 8. Migração do amigo-secreto

- **As declarações vão para o `schema()`,** preservando os nomes de entidades, links e o atributo `chave`.
- **O push de produção deve mostrar só adições:**
  - os atributos novos das entidades de command;
  - `icSteps`, `icRuns`, `icSchedules` e `icWorker`, com as regras.

  Isso é conferido no app de teste antes do corte. As entidades do motor não têm links nem cascatas (seção 5.1), então o primeiro push não fixa nenhum `onDelete` difícil de mudar depois.
- **Atributos que saem:** nenhum, para o push não ter remoções. `attempts` já existe. Se `error` tiver texto antigo, ele fica.
- **Handlers reescritos** com `steps`, `done` e `fail(código)`. Os códigos substituem as constantes `MSG_*`, e as mensagens vão para o `errors` da declaração.
- **Regras do app:** `participantes`, `restricoes` e `grupos` passam a usar `semCommandAberto(...)` (as `locks`) no lugar do `semSorteioEmAndamento` manual.
- **Somem:**
  - `worker/commands.ts`, `worker/nucleo/progresso.ts` e a regra `$streams`;
  - o `onEvent` com `if`s;
  - o cálculo da chave e o `mensagemPedido` no front;
  - o stream no `PainelSorteio`.
- **`reprocessar-exclusoes`, `limpar-historico` e `atualizar-estatisticas` viram `cron`.** O `limpar-historico` não apaga commands, que são dados do app. Ele apaga `icRuns` encerrados e **todo** `icSteps` com mais de 30 dias.
- **Ao fim:**
  - o OpenWorkflow sai;
  - o `ow.db` fica 30 dias e depois é removido;
  - o app `amigo-painel` é desativado.
- **Commands em andamento no corte** são reexecutados desde o início pelo motor novo (seção 5.3, item 2).
- **Corte:** o roteiro de `docs/runbooks/corte-instant-commands.md`.

### 9. Testes

- **O motor contra o `MemoryStore`:**
  - cenários portados da suíte do OpenWorkflow: replay, nomes, retry/backoff, esgotamento, sleep, prazo, limite de passos, não determinismo, cancelamento;
  - os nossos, por injeção de falha:
    - `crashAfter: "<passo>"`;
    - **`loseResponseOn: "<passo>"`**, em que o commit é aplicado mas o motor recebe erro;
    - dois motores sobre o mesmo store;
    - command apagado antes e durante o `done`;
    - terminal concorrente (`done` × `failed`);
    - `serialização por escopo`;
    - cron sem duplicar ao reiniciar.
- **O `InstantStore` contra o app de teste:** a mesma suíte de contrato, inclusive as três recusas da tabela de restrições.
- **Wrappers:**
  - testes de tipos (`useQuery`/`transact` intactos; `useCommand`, `fail` e `steps` tipados pelo schema);
  - o push com `commands`;
  - as regras geradas (`create`, `unique`, `locks`) no app de teste;
  - `useCommand` com `latest`, `rejected` e offline;
  - um teste que varre o bundle do front e falha se aparecer código de `instant-commands/admin`.
- **`testCommand(schema, handlers).as(usuario).send("sorteio", args)`:** o caminho completo contra o app de teste, com regras e motor.
- **O e2e de produção** roda no fim do corte.

### Ordem sugerida de construção (o builder pode reordenar)

1. **Protótipo:** `Object.assign` no `db` do Svelte com runes, `S["commands"]` inferido, push com `commands`, e `request.time` no CEL do instantdb-rust.
2. **O motor com `Store`/`MemoryStore`** e a suíte de cenários e falhas.
3. **O `InstantStore`** e a suíte de contrato no app de teste.
4. **`schema()`/`command()`/`perms()`** (`unique`, `locks`, `errors`/`rejected`) e os wrappers de front e admin.
5. **Migração do amigo-secreto,** `bun run dev`, runbook e corte.

## Futuro (fora deste design)

- **Regras CEL com caminhos tipados** (`g.authIn("grupo.organizador.id")`) e, depois, avaliação no cliente, para `sortear.blockedBy` antes de enviar sem gastar token de rate limit.
- **`ctx.snapshot` / `ifUnchanged`,** para o que não puder ser travado por `locks`.
- **Camada otimista dos efeitos** (`optimistic(args) => patch` local).
- **Modelo de diário de eventos** e vários workers. No instantdb-rust, escrita condicional por valor e fila puxada (`SKIP LOCKED`).
- **Mutations síncronas por RPC;** tela de admin de execuções.

## O que fica com o builder

- Presets de `retry` e valores padrão (prazo, teto de operações, espera no `SIGTERM`, heartbeat, intervalo da consulta periódica, buffer da fase).
- A biblioteca de cron e o fuso horário.
- O namespace do `uuidv5` e a forma exata dos ids determinísticos.
- Os detalhes da fila em memória e da serialização por escopo.
- Se a chamada solta de `fail` estreita o tipo; documentar o que funcionar.
