# Migração do amigo-secreto para a instant-commands V3: plano de implementação

> **Nomenclatura:** este plano chama o motor próprio de "v2"; no registro oficial ele é a **V3** (a V2 é a spec de 2026-11-27, superada). Executado; corte em 2026-11-28. Registro das versões: `docs/README.md`.

> **Para agentes:** SUB-SKILL OBRIGATÓRIA: use superpowers:subagent-driven-development (recomendado) ou superpowers:executing-plans para implementar este plano tarefa por tarefa. Os passos usam checkbox (`- [ ]`).

**Objetivo:** trocar, no amigo-secreto, a v1 da `instant-commands` com OpenWorkflow pela v2 (wrapper do `db` + motor próprio), em produção, com o `bun run dev` novo e sem OpenWorkflow, `ow.db` ou painel.

**Arquitetura:**
- **Declarações:** os três commands vão para `schema()` em `pacotes/instant`.
- **Handlers:** reescritos com `handler()`, `steps`, `done` e `fail(código)`.
- **Crons:** os três agendamentos viram `cron()`.
- **Front:** usa `db.useCommand`.
- **Regras do app:** passam a usar `semCommandAberto` (as `locks`).
- **Corte:** um só, pelo runbook.

**Stack:** a do plano anterior, mais SvelteKit (app), Dokku (worker) e Cloudflare Workers (front).

**Spec:** `docs/superpowers/specs/2026-11-28-instant-commands-wrapper-motor-design.md` (revisão 2), seções 7 e 8.

**Depende de:** `docs/superpowers/plans/2026-11-28-instant-commands-motor.md`, concluído. Use as interfaces de lá (`schema`, `command`, `perms`, `semCommandAberto`, `handler`, `cron`, `init` de `instant-commands/admin` e de `instant-commands/svelte`, `testCommand`).

## Restrições globais

- **Tudo da seção "Restrições globais" do plano anterior** (SDK 1.0.67 congelado, nada de `.env` em comandos, logs sem dado pessoal, sem texto de exceção no banco).
- **Testes do amigo-secreto só no app `amigo-secreto-teste`** (`INSTANT_TEST_*`). O `bun run dev` usa só `amigo-secreto-dev` (`INSTANT_DEV_*`). Produção só no corte (Tarefa 8), **com ok explícito do Thomaz** antes de cada passo de produção.
- **O push de produção só pode ter adições.** Nenhum atributo, entidade ou link removido ou renomeado. Os nomes `sorteios`, `reaberturas`, `pedidosExclusao`, `sorteioGrupo`, `reaberturaGrupo`, `pedidoExclusaoUsuario` e o atributo `chave` ficam como estão.
- **Os nomes dos commands não mudam:** `sorteio`, `reabertura`, `exclusao-conta`. Os dos crons também: `limpar-historico`, `atualizar-estatisticas`, `reprocessar-exclusoes`.
- **Mensagens ao usuário:** os textos atuais das constantes `MSG_*` (`worker/handlers/*.ts`) e de `mensagemPedido` (`PainelSorteio.svelte`), copiados literalmente para `errors`/`rejected`/`defaultErrorMessage`.
- **Saídas de passo:** só ids, contagens e números. O `carregar` do sorteio devolve ids de participantes, restrições e pares, nunca apelidos.
- **Trabalhe numa branch** (`feat/instant-commands-motor`). A `main` só recebe o merge no fim do corte, depois do e2e, porque cada push na `main` publica o front.

## Foco da revisão

1. **Organizador clica duas vezes rápido em "Sortear":** um pedido só; o segundo vira `rejected.duplicate` com o texto atual, sem erro solto na tela. Teste na Tarefa 5.
2. **Organizador tenta remover um participante ou editar restrições durante o sorteio:** recusa clara pela regra (`locks`), e o sorteio termina `done` com os participantes do início. Teste na Tarefa 2.
3. **Organizador apaga o grupo durante o sorteio ou a reabertura:** nenhum `sorteios`/`reaberturas` órfão recriado, e o worker não registra erro. Teste na Tarefa 3.
4. **Pessoa pede exclusão de conta e o Instant cai por horas:** o pedido continua sendo tentado (sem `deadline`, `maxQueueAge: null`, retry `"longo"`), e o `reprocessar-exclusoes` cobre o `failed`. Teste na Tarefa 3.
5. **Página do grupo recarregada no meio do sorteio:** mostra a fase atual e depois `done`, sem "piscar" erro. Teste na Tarefa 5 (teste de componente, ou e2e local contra o app de teste).

---

### Task 1: `bun run dev` contra o app de desenvolvimento

**Arquivos:**
- Criar: `scripts/dev.ts`. Ele roda em paralelo, com prefixo nos logs:
  - push de schema e regras no alvo `dev` (`infra/instant/instant-cli.sh dev push`), refeito quando `pacotes/instant/**` muda;
  - `bun --watch worker/main.ts`, com `INSTANT_APP_ID`/`INSTANT_ADMIN_TOKEN` vindos de `INSTANT_DEV_*` e `NODE_ENV=development`;
  - `vite dev` no `app`, com `PUBLIC_INSTANT_APP_ID` do app de dev.

  Encerra os três no Ctrl+C.
- Modificar: `package.json` da raiz, com o script `"dev": "bun scripts/dev.ts"`.
- Modificar: `README.md`, seção "Rodar local", que passa a recomendar `bun run dev` e remove o aviso de que o `vite dev` aponta para produção.
- Modificar: `app/.env.development`, que passa a apontar para o app de dev.

**Interfaces:** nenhuma de código.

- [ ] **Passo 1:** implementar `scripts/dev.ts`. Ele lê as variáveis pelo carregamento automático do Bun (rodar a partir da raiz); o comando não cita o arquivo de ambiente.
- [ ] **Passo 2:** `bun run dev`. Esperado:
  - o push no app de dev aplica;
  - o worker loga `ic.worker.started`, ou o log atual da v1 enquanto a Tarefa 4 não acontece;
  - o front abre em `localhost` logado no app de dev, conferido pelo `appId` no painel de rede.
- [ ] **Passo 3:** commit: `chore: bun run dev contra o app amigo-secreto-dev`.

### Task 2: Declarações no `schema()` e regras com `locks`

**Arquivos:**
- Modificar: `pacotes/instant/schema.ts`. Passa a usar `schema()` com `commands: { sorteio, reabertura, "exclusao-conta" }`, com as declarações de hoje (`pacotes/instant/commands.ts`) traduzidas:
  - **`sorteio`:** `args.grupo = command.link("grupos", { reverse: "sorteios", onDelete: "cascade", name: "sorteioGrupo" })`, `rodada: i.number()`, `unique: { args: ["grupo","rodada"], attr: "chave" }`, `locks: "grupo"`, `deadline: "10m"`, `errors`: `RODADA_INVALIDA`, `PARTICIPANTES_MUDARAM`, `GRUPO_ENCERRADO`, `GRUPO_INEXISTENTE` (textos das `MSG_*` atuais; `GRUPO_INEXISTENTE` = "O grupo não existe mais"), `rejected.duplicate`/`rateLimited` com os textos de `mensagemPedido`, `defaultErrorMessage` = `MSG_PADRAO_SORTEIO`;
  - **`reabertura`:** `locks: "grupo"`, `deadline: "10m"`, `errors` a partir das `MSG_*` de `worker/handlers/reabertura.ts`;
  - **`exclusao-conta`:** sem `locks` e sem `deadline`, `maxQueueAge: null`.

  O `bind.chaveCerta` sai (o `unique` gera a conferência).
- Modificar: `pacotes/instant/perms.ts`.
  - Passa a usar `perms(schema, basePerms)`.
  - Em `participantes`, `restricoes` e nas edições de `grupos` que afetam o sorteio, troca `semSorteioEmAndamento` por `semCommandAberto(schema.commands.sorteio, "grupo")` e acrescenta `semCommandAberto(schema.commands.reabertura, "grupo")` onde hoje há `emAberto("grupo.reaberturas.status")`.
  - Mantém a regra `$streams` até a Tarefa 7.
- Modificar: `pacotes/instant/commands.ts`. Passa a reexportar `schema.commands.*` com os nomes atuais (`sorteio`, `reabertura`, `exclusaoConta`), para o MCP e os scripts compilarem até a Tarefa 7.
- Teste: `pacotes/instant/testes/permissoes.*.test.ts`, com os casos de `chaveCerta` adaptados à regra gerada, mais `pacotes/instant/testes/permissoes.locks.test.ts` (novo).

**Interfaces:**
- Produz: `schema.commands.sorteio | reabertura | "exclusao-conta"` (os `CommandDecl`), usados pelas Tarefas 3 a 6.

- [ ] **Passo 1:** escrever `permissoes.locks.test.ts`:
  - **(Foco 2)** com um `sorteios` `pending` no grupo, o organizador recebe recusa ao remover um participante (`update removido`), ao criar uma restrição e ao entrar com um participante novo pelo código. Depois de o command virar `done` (escrito pelo admin), as três são aceitas;
  - o mesmo com uma `reaberturas` `running`.
- [ ] **Passo 2:** `infra/instant/instant-push.sh teste`, depois `cd pacotes/instant && bun run test`. Esperado: o teste novo falha (regras antigas) e os outros passam.
- [ ] **Passo 3:** implementar as mudanças de schema e regras.
- [ ] **Passo 4:** `infra/instant/instant-push.sh teste`. Esperado: o diff do push mostra **só adições** (atributos padrão novos, `indexed` novos, as quatro entidades do motor e as regras). Se aparecer qualquer remoção ou renomeação, pare e corrija os nomes (`name` do link, `uniqueAttr`).
- [ ] **Passo 5:** `cd pacotes/instant && bun run test`. Esperado: PASS.
- [ ] **Passo 6:** commit: `feat(instant): commands no schema() e locks nas regras`.

### Task 3: Handlers reescritos

**Arquivos:**
- Modificar: `worker/handlers/sorteio.ts`, `reabertura.ts` e `exclusaoConta.ts`, com `handler(schema.commands.x, { retry, queue, steps, run })`, e `worker/handlers/comum.ts` (sai `RETRY_PASSO_PADRAO`, porque `retry: "longo"` o substitui).
- Remover: `worker/handlers/teste.ts`, se só servia ao runner v1 (confira os usos antes).
- Teste: `worker/handlers/*.test.ts`, adaptados para `runCommand` (unitário, `MemoryStore`) e `testCommand` (integração, app de teste).

**Interfaces:**
- Consome: `handler`, `Passo`, `testCommand`, `runCommand` (plano anterior).
- Produz:
  - `sorteio({ segredo }): HandlerDef`, com `queue: { by: "grupo" }`, `retry: "longo"`, passos `carregar` e `gravarPares`;
  - `reabertura: HandlerDef`, com `queue: { by: "grupo" }`, `retry: "longo"`, passos `carregar` e `reabrir`;
  - `exclusaoConta: HandlerDef`, com `retry: "longo"`, passos `limparDados` e `apagarUsuario`.

**Regras da reescrita:**
- **Sorteio:**
  - `carregar` devolve só ids e números e chama `s.fail("RODADA_INVALIDA" | "GRUPO_INEXISTENTE" | "GRUPO_ENCERRADO")`;
  - `gravarPares` devolve `s.done([...], { pares })` com o grupo em `update(..., { upsert: false })`;
  - **sem** `estadoAtual`, **sem** a checagem de participantes (as `locks` garantem), **sem** `{ ignorado }`;
  - a fase vem de `ctx.progress("embaralhando" | "sorteando")`;
  - a semente continua `seedDoSorteio(segredo, s.command.id)`.
- **Reabertura:** `reabrir` devolve `s.done([...], { pares })`, apagando os pares, com o grupo em `upsert: false` e as irmãs abertas em `update(..., { upsert: false })` para `failed` com o código de "não está sorteado". **As irmãs são outros commands:** não use `ctx.schedule.cancel`. Grave direto `status: "failed"`, `errorCode` e `error` na mesma transação. O motor não executa um command que já encontra em status terminal (plano anterior, Tarefa 4).
- **Exclusão de conta:** `limparDados` com `commit` (ou sem, se idempotente por leitura atual), e `apagarUsuario` com `s.done([...], resumo)`.

- [ ] **Passo 1:** adaptar os testes:
  - sorteio (`testCommand`): `done` com N pares, cada participante com exatamente um par; rodada inválida com `error.code === "RODADA_INVALIDA"` e a chave liberada;
  - **(Foco 3)** apagar o grupo enquanto `carregar` está em andamento: nenhum `sorteios` com o id do command no fim, e nenhum log `ic.command.failed`;
  - reabertura: `done`, sem pares, grupo `aberto`, `rodadaBase` gravada;
  - exclusão: `done` e usuário apagado;
  - **(Foco 4)** `runCommand(exclusaoConta, ..., { faults: [{ kind: "transient", times: 20 }] })`: termina `done` sem `failed`, com o tempo simulado avançado;
  - sorteio com `loseResponse` no `gravarPares`: pares gravados uma vez (contagem no app de teste).
- [ ] **Passo 2:** rodar `cd worker && bun run test` e confirmar que falham.
- [ ] **Passo 3:** reescrever os handlers.
- [ ] **Passo 4:** rodar `cd worker && bun run test` e confirmar PASS.
- [ ] **Passo 5:** commit: `feat(worker): handlers na instant-commands v2`.

### Task 4: Crons e `main.ts`

**Arquivos:**
- Criar: `worker/crons.ts`, com:
  - `limparHistorico`: `cron({ name: "limpar-historico", schedule: "0 5 * * *", timezone: "America/Sao_Paulo" })`. Apaga `icRuns` encerrados e todo `icSteps` com `createdAt` de mais de 30 dias, em lotes de até 500;
  - `estatisticas`: `cron({ name: "atualizar-estatisticas", schedule: "0 * * * *", runOnStart: true })`, com a lógica atual de `worker/workflows/estatisticas.ts`;
  - `reprocessarExclusoes`: `cron({ name: "reprocessar-exclusoes", schedule: "0 4 * * *", timezone: "America/Sao_Paulo" })`, com a lógica atual de `worker/schedules/reprocessarExclusoes.ts`, ajustada para criar o pedido com `create` e o status `pending` padrão.
- Modificar: `worker/main.ts`, que passa a ter o formato da spec, seção 6 (`init`, `handle` ×3, `cron` ×3, `startWorker()`), mantendo a validação do `SORTEIO_SEGREDO` com log claro.
- Remover: `worker/commands.ts`, `worker/workflows/*`, `worker/schedules/*` (a lógica foi movida), `worker/nucleo/logEvento.ts` e o teste dele, se não tiverem mais uso.
- Modificar: `worker/package.json`. Sai `openworkflow`.
- Teste: `worker/crons.test.ts`, com as lógicas puras de `estatisticas`/`reprocessar`/`limpar` contra o app de teste, e `worker/main.test.ts` adaptado (o boot falha sem segredo e sobe com tudo).

- [ ] **Passo 1:** escrever e adaptar os testes:
  - `limparHistorico` apaga um `icSteps` de 31 dias e mantém um de 29;
  - `reprocessar` cria um pedido novo para usuário com `failed` e nenhum aberto, e não cria se já houver `pending`;
  - `main` sem `SORTEIO_SEGREDO` sai com código 1 e log `worker.segredo_invalido`.
- [ ] **Passo 2:** rodar `cd worker && bun run test` e confirmar que falham.
- [ ] **Passo 3:** implementar e remover os arquivos obsoletos.
- [ ] **Passo 4:** `cd worker && bun run test`, depois `bun run dev`. Esperado: testes PASS, e no dev, criar um grupo, sortear e reabrir pela tela termina `done`.
- [ ] **Passo 5:** commit: `feat(worker): crons e main.ts na v2, sem OpenWorkflow`.

### Task 5: Front com `useCommand`

**Arquivos:**
- Modificar:
  - `app/src/lib/instant.ts`: `init` passa a vir de `instant-commands/svelte`;
  - `app/src/lib/components/PainelSorteio.svelte`: `db.useCommand("sorteio", { latest: { grupo } })` e `db.useCommand("reabertura", { latest: { grupo } })`. Saem o `pedirSorteio` com `chave`, o `mensagemPedido`, o leitor de stream e `fasePorStatus`. Ficam os textos de fase (`nomeFase`) e as regras de tela;
  - `app/src/routes/(app)/conta/+page.svelte`: `db.useCommand("exclusao-conta")`;
  - `app/src/lib/grupo/consultas.ts`, `regras.ts` e os testes: o estado do pedido passa a vir do `useCommand`; o que só derivava status de `sorteios`/`reaberturas` sai, e as regras de tela que dependem de grupo/rodada ficam;
  - `app/src/routes/(app)/grupos/[id]/+page.svelte` e `ConfiguracoesGrupo.svelte`: ajustar ao que saiu de `consultas.ts`.
- Criar: `app/src/lib/bundle.test.ts`, que roda `vite build` (ou lê o build existente em `app/.svelte-kit/output/client`) e falha se algum arquivo contiver `instant-commands/src/admin`, `@instantdb/admin` ou `SORTEIO_SEGREDO`.

- [ ] **Passo 1:** testes:
  - `regras.test.ts`/`consultas.test.ts` adaptados;
  - **(Foco 1)** um teste do `createCommandStore` com o schema do app (core, app de teste) que chama `send` duas vezes seguidas para a mesma rodada: um command só, e o segundo resultado é `rejected.code === "duplicate"` com o texto de `mensagemPedido` para `record-not-unique`;
  - **(Foco 5)** com um `sorteios` `running` e `phase: "sorteando"` gravado pelo admin, um store novo com `latest` vê `running` e `phase === "sorteando"` na primeira entrega, e depois `done` quando o admin conclui, sem estado `failed` intermediário;
  - `bundle.test.ts`.
- [ ] **Passo 2:** rodar `cd app && bun run test` e confirmar que falham.
- [ ] **Passo 3:** implementar.
- [ ] **Passo 4:** `cd app && bun --bun svelte-check && bun run test`. Esperado: sem erros e PASS.
- [ ] **Passo 5:** `bun run dev`, sortear, recarregar a página no meio, ver a fase e o `done`, tentar sortear duas vezes rápido e ver a recusa. Registrar no commit o que foi conferido.
- [ ] **Passo 6:** commit: `feat(app): useCommand no painel do sorteio e na conta`.

### Task 6: MCP e e2e de produção

**Arquivos:**
- Modificar: `mcp/ferramentas.ts` e o teste. Ele só lê `sorteio.status === "done"`, então só confirme que compila com o schema novo. O Dockerfile do MCP copia `pacotes/instant`; confira se ele precisa agora de `pacotes/instant-commands/src/define` (import do `schema()`) e acrescente ao `COPY` se precisar.
- Modificar: `scripts/e2e-producao.ts`. Usa `createCommandStore` (core, com o usuário de teste) no lugar de `sendCommand`, sem calcular `chave`, e espera `done` pelo store.
- Modificar: `worker/Dockerfile`, se a cópia de `pacotes/instant-commands` mudou (as pastas novas `src/define`, `src/engine`, `src/admin`).

- [ ] **Passo 1:** `cd mcp && bun run test`. Esperado: PASS.
- [ ] **Passo 2:** `docker build` do worker e do MCP com os Dockerfiles do repositório (como no corte anterior), depois rodar cada container sem env. Esperado: o build conclui, e o container falha só por variável ausente (log `worker.config_ausente`), não por módulo faltando.
- [ ] **Passo 3:** rodar o `scripts/e2e-producao.ts` contra o **app de dev** (variáveis de dev; o script aceita o alvo por argumento; acrescente `--alvo dev` se ainda não existir). Esperado: duas rodadas de sorteio e uma reabertura `done`, e zero sobras.
- [ ] **Passo 4:** commit: `chore: MCP, e2e e Dockerfiles para a v2`.

### Task 7: Limpeza da v1 e da infra do OpenWorkflow

**Arquivos:**
- Remover da `instant-commands`:
  - a v1 (`src/*.ts` antigos que não são usados pela v2, `src/worker/`, `testes/app`, `testes/integracao`, `testes/e2e`, `testes/tipos` v1);
  - as entradas `./client` e `./worker`, e a dependência `openworkflow`.

  Promova `testes/v2/*` para `testes/*`, ajustando os scripts. Antes, confirme por busca que nada fora do pacote importa a v1.
- Remover: `worker/nucleo/progresso.ts` e a regra `$streams` em `pacotes/instant/perms.ts`; `pacotes/instant/commands.ts`, se a Tarefa 6 eliminou os usos.
- Modificar: `infra/dokku/provisionar.sh`.
  - Acrescenta `checks:disable` no `amigo-worker` (idempotente, como no painel).
  - Retira o `amigo-painel` do loop e o `OW_DB` do `cfg`.
  - Mantém o volume `amigo-workflows` montado: ele é desmontado só 30 dias depois do corte; deixe um comentário com a data.
- Remover: `infra/painel/` e as referências em `infra/README.md` e `docs/README.md`.
- Modificar: `infra/instant/instant-apps.sh`. O app `instant-commands-teste` (v1) pode sair da lista; o app em si fica na VPS.

- [ ] **Passo 1:** `bun run test` na raiz. Esperado: todos os workspaces PASS.
- [ ] **Passo 2:** `git grep -n "openworkflow\|sendCommand(db.core\|instant-commands/worker\|ow\.db"`. Esperado: só ocorrências em `docs/` históricos.
- [ ] **Passo 3:** commit: `chore: remove a v1, o OpenWorkflow e o painel`.

### Task 8: Runbook e corte em produção

**Precisa de ok explícito do Thomaz antes do Passo 3 e de cada passo de produção.**

**Arquivos:**
- Criar: `docs/runbooks/corte-instant-commands-motor.md`, a partir de `docs/runbooks/corte-instant-commands.md`, com estes passos:
  1. backup do Postgres (`dokku postgres:backup instant-db vps-mercurio-backups/postgres`) e verificação (s3, gpg, `pg_restore -l`);
  2. contagem de commands abertos em produção (script temporário na raiz que imprime só contagens);
  3. `infra/instant/instant-push.sh prod`, com o diff conferido (só adições), e um segundo push sem diff;
  4. `provisionar.sh` (checks desligados no worker, painel fora);
  5. deploy do worker (`infra/dokku/deploy.sh amigo-worker`), com conferência do log `ic.worker.started` e de que os commands abertos foram retomados;
  6. deploy do MCP;
  7. front (`infra/front.sh`);
  8. e2e de produção;
  9. merge na `main` e push;
  10. desativar `amigo-painel` (`dokku apps:destroy` só com ok, depois do e2e);
  11. lembrete datado (+30 dias) para desmontar o volume `amigo-workflows` e apagar o `ow.db`.
- Modificar: `docs/ideias/` e o `README` (status da migração), depois do corte.

- [ ] **Passo 1:** escrever o runbook.
- [ ] **Passo 2:** commit: `docs(runbooks): corte para o motor próprio`.
- [ ] **Passo 3:** com ok do Thomaz, executar o runbook passo a passo, registrando a saída (só contagens e status) de cada passo no próprio runbook, na seção "Execução de AAAA-MM-DD".
- [ ] **Passo 4:** commit: `docs: corte para o motor próprio em produção`.
