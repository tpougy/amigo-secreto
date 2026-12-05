# `instant-commands` em repositório próprio, publicado no npm: contexto e plano preliminar

**Data:** 2026-11-29 · **Origem:** repositório `amigo-secreto` (este), commit `a53476b` na `main`
**Para quem:** o agente que vai executar a migração **a partir do repositório novo**. Este documento é o
ponto de partida; o código-fonte de verdade está em `pacotes/instant-commands/` deste repositório.

---

## 1. Objetivo

A biblioteca `instant-commands` chegou a uma versão estável (V3, "motor próprio"; a V1 e a V2 foram superadas) que cobre tudo o que o
amigo-secreto precisa e já roda em produção desde 2026-11-28. Queremos:

1. **Tirá-la do monorepo** do amigo-secreto para um **repositório próprio** no GitHub (`tpougy/instant-commands`,
   ainda não existe), **preservando o histórico git** da pasta.
2. **Publicá-la no npm**, para ser usada em outros projetos com `bun add instant-commands` em vez de `workspace:*`.
3. Ao final, **o amigo-secreto passar a consumir a versão publicada** e remover a cópia local.

Não é objetivo: mudar o comportamento do motor, criar features ou reescrever a API. A migração é de
empacotamento, repositório e distribuição. Qualquer mudança de API deve ser mínima e justificada (ver §6).

## 2. Contexto da plataforma

- **Instant (InstantDB)** é um banco reativo "client-first": o browser escreve direto no banco, sob
  regras (CEL) declaradas em `instant.perms.ts`; não há funções de servidor nem fila dentro de transação.
- Usamos **Instant self-hosted** via **instantdb-rust** (fork comunitário, servidor em Rust), em
  `https://instant.tpou.gy`. O fim do serviço hospedado do Instant não nos afeta. O fork tem
  diferenças de comportamento que a biblioteca contorna (README da lib, seção "Server notes"):
  creates concorrentes com o mesmo id se mesclam, `record-not-unique` espúrio, `request.time`
  inutilizável nas regras.
- Os SDKs `@instantdb/core`, `@instantdb/admin`, `@instantdb/svelte` e `instant-cli` estão **fixados em
  `1.0.67`**. A lib lê um campo interno do SDK (`_reactor.status`) para detectar offline, e há teste
  que fixa isso; por isso a versão exata importa.
- Stack do projeto: **Bun 1.4.5** (nunca Node para rodar o projeto), TypeScript, Svelte 5/SvelteKit no front,
  worker Bun em Dokku numa VPS. O amigo-secreto é o piloto da stack do "Pluto"; os próximos projetos
  vão reutilizar a `instant-commands`, daí a publicação.

## 3. Contexto da biblioteca

### 3.1 O que ela faz

Comandos duráveis sobre o Instant: o cliente cria uma linha `pending` (o *command*), o motor do worker a
descobre sozinho (assinatura dos `pending` + consulta periódica; sem webhook), executa o handler como workflow durável (passos memoizados, retry com backoff,
exactly-once nas escritas via guarda única em `icSteps`), e grava o desfecho na mesma linha, que o front
acompanha em tempo real. Inclui crons, agendamento/cancelamento, locks via regras, `unique`, rate limit,
limpeza de histórico embutida (`ic-history-cleanup`) e utilitários de teste. Todo o estado do motor
vive no próprio Instant (`icSteps`, `icRuns`, `icSchedules`, `icWorker`); não há banco extra.

**Leia primeiro:** `pacotes/instant-commands/README.md` (completo, em inglês, ~27 KB; é a documentação
pública e já está escrito para isso).

### 3.2 Estado atual do pacote

- Caminho: `pacotes/instant-commands/` · ~12 mil linhas TS (src + testes) · 65 commits tocam a pasta.
- `package.json`: `"name": "instant-commands"`, `"private": true`, `"type": "module"`, **sem build**:
  os `exports` apontam direto para `.ts` (Bun e Vite consomem TS cru no monorepo).
- Entradas (`exports`):

  | Import | Arquivo | Ambiente |
  |---|---|---|
  | `instant-commands` | `src/index.ts` | tipos e erros (browser-safe) |
  | `instant-commands/schema` | `src/schema.ts` | browser-safe |
  | `instant-commands/perms` | `src/perms.ts` | browser-safe |
  | `instant-commands/svelte` | `src/front/svelte.svelte.ts` | browser, **usa runes (`$effect`)** |
  | `instant-commands/core` | `src/front/core.ts` | browser |
  | `instant-commands/admin` | `src/admin/index.ts` | servidor (worker) |
  | `instant-commands/testing` | `src/admin/testing.ts` | servidor/testes |

- Dependências de runtime: `@instantdb/admin@1.0.67`, `@instantdb/core@1.0.67`, `@standard-schema/spec@1.1.0`,
  `croner@9.1.0`. Dev: `typescript@5.9.3`, `@types/bun@1.4.5`, `zod@4.6.7`, `@instantdb/svelte@1.0.67`, `svelte@^5.57.3`.
  Built-ins usados no código de produção: só `node:crypto` (`src/engine/ids.ts`) e `process.env.NODE_ENV`
  (`src/admin/init.ts`). Ou seja, roda em Bun e em Node.
- `src/browser-safety.test.ts` garante que as entradas de browser não alcançam `node:*`, o SDK admin nem o motor.
  Preservar esse teste (e adaptá-lo para olhar também o `dist/`, se fizer sentido).
- `src/engine/store-contract.ts` **não é teste, mas importa `bun:test`** (suíte de contrato reutilizada por
  `memory-store.contract.test.ts`). Não pode ir para o pacote publicado: excluir do build ou mover para `testes/`.
- `tsconfig.json` estende `../../tsconfig.base.json` (strict, `moduleResolution: bundler`, ES2023,
  `types: ["bun"]`, `noEmit`). O repo novo precisa de um tsconfig próprio. `tsconfig.readme.json` compila
  `testes/tipos/readme.ts`, que espelha o exemplo do README (manter os dois em sincronia continua valendo).

### 3.3 Testes

- `bun run test` = `tsc` (projeto + exemplo do README) + testes unitários (`src/**`, Bun test) +
  testes de integração (`testes/integracao/**`) **contra um app Instant real**.
- Integração usa o app **`instant-commands-teste-v2`** no Instant self-hosted, via `IC2_TEST_APP_ID` e
  `IC2_TEST_ADMIN_TOKEN` (+ `INSTANT_API_URI`, padrão `https://instant.tpou.gy`), lidos de `../../.env` (`--env-file`).
- O schema/regras do app de teste ficam em `testes/app/schema.ts` e `testes/app/perms.ts`, aplicados por
  `testes/push-app-teste.sh`, que hoje **depende de `infra/instant/instant-cli.sh`** do monorepo
  (lê o `.env` da raiz e chama `bunx --bun instant-cli@1.0.67 push --app ... --yes`, com
  `INSTANT_CLI_API_URI` e `INSTANT_APP_ADMIN_TOKEN`). O repo novo precisa de um script equivalente autocontido.
- `testes/garantias.json` + `testes/integracao/garantias.test.ts` verificam premissas sobre o servidor.
- Os testes unitários não precisam de rede; os de integração sim (e de segredos).
- Atenção ao ambiente desta máquina: um hook recusa comandos de shell que citem `.env` literalmente;
  rode-os via scripts do `package.json`.

### 3.4 Consumidores hoje (todos neste monorepo, via `workspace:*`)

- `app/` (SvelteKit): `app/src/lib/instant.ts` usa `instant-commands/svelte`.
- `worker/` (Bun, Dokku app `amigo-worker`): `worker/main.ts`, `worker/crons.ts`, `worker/handlers/*`.
  `worker/Dockerfile` copia `pacotes/instant-commands/package.json` e `src/` e instala com `--filter instant-commands`.
- `pacotes/instant/` (`@amigo/instant`: schema e regras do amigo-secreto) usa `schema`/`perms`.
- Raiz: `package.json` lista em `devDependencies`. `infra/instant/instant-apps.sh` e `.env.example` gerenciam `IC2_*`.

`pacotes/instant` e `pacotes/dominio` são do amigo-secreto e **não** migram.

### 3.5 Documentação de design (histórico, neste repo)

- `docs/superpowers/specs/2026-11-28-instant-commands-wrapper-motor-design.md`: design da V3 (atual). O README aponta para ele.
- `docs/superpowers/specs/2026-11-27-instant-commands-v2-design.md` (V2, superada, nunca implementada),
  `2026-11-25-instant-commands-design.md` (V1 com webhook/assinatura, superada e removida), `2026-11-25-instant-commands-onfailure-design.md` e planos em `docs/superpowers/plans/`.
- Runbooks do corte (`docs/runbooks/corte-instant-commands*.md`) e `docs/ideias/migracao-instant-commands.md`
  são do amigo-secreto (adoção da lib), não da lib: ficam aqui.

## 4. Decisões a confirmar com o Thomaz antes de executar

Recomendação em negrito; o agente executor deve confirmar antes de publicar qualquer coisa
(publicação no npm é pública e praticamente irreversível: `unpublish` só em 72 h e o nome/versão fica queimado).

1. **Nome no npm.** `instant-commands` está **livre** (consultado em 2026-11-29, 404 no registry), assim
   como `@tpougy/instant-commands`. **Recomendo `instant-commands` sem escopo** (é o nome que todo o código e o
   README já usam; zero renomeação). Alternativa: escopo `@tpougy/` se quiser evitar parecer pacote oficial
   do Instant. Confirmar disponibilidade de novo na hora de publicar.
2. **Visibilidade do repo:** **público** (`tpougy/instant-commands`), coerente com pacote público e licença **MIT**
   (a mesma do amigo-secreto, `Copyright (c) 2026 Thomaz Pougy`).
3. **Versão inicial:** **`0.1.0`** na primeira publicação (valida o empacotamento com o amigo-secreto
   consumindo do npm), e `1.0.0` logo depois, com a API congelada. Alternativa: direto `1.0.0`.
4. **Escopo do runtime:** **Bun como ferramenta de desenvolvimento e teste; pacote publicado roda em Bun e em
   Node ≥ 20** (o código já é compatível). Declarar `engines` sem impor Bun.
5. **Limpeza de nomes antes do 1.0** (ver §6): remover o sufixo `V2` dos tipos públicos. Recomendo **sim**, antes do `1.0.0`.
6. **Testes de integração no CI:** **só unitários + `tsc` no CI** por padrão; integração rodando local (e,
   opcionalmente, num job manual com segredos do Instant self-hosted). O Instant é self-hosted, então
   expor o token de admin de um app de teste em GitHub Actions é aceitável só para um app dedicado e descartável.

## 5. Plano preliminar

### Fase 0 — Preparação (no amigo-secreto)

- Congelar `pacotes/instant-commands/`: nenhuma mudança nele até o amigo-secreto apontar para o npm
  (ou, se houver, repetir a extração/portar o commit).
- Anotar o commit de origem (hoje `a53476b`).

### Fase 1 — Repositório novo com histórico

- Extrair o histórico com `git filter-repo` a partir de um **clone descartável** do amigo-secreto (nunca no
  clone de trabalho):
  ```sh
  git clone --no-local /home/thomaz/pessoal/amigo-secreto /tmp/ic-extract && cd /tmp/ic-extract
  git filter-repo \
    --path pacotes/instant-commands/ \
    --path docs/superpowers/specs/2026-11-25-instant-commands-design.md \
    --path docs/superpowers/specs/2026-11-25-instant-commands-onfailure-design.md \
    --path docs/superpowers/specs/2026-11-27-instant-commands-v2-design.md \
    --path docs/superpowers/specs/2026-11-28-instant-commands-wrapper-motor-design.md \
    --path-rename pacotes/instant-commands/: \
    --path-rename docs/superpowers/specs/:docs/design/
  ```
  (Ajustar a lista de specs/planos que fizerem sentido; os specs podem citar caminhos do amigo-secreto, o que é
  aceitável como histórico.)
- Os commits mantêm as mensagens originais (em português, com prefixos `feat(instant-commands)`, etc.). Não reescrever.
- Criar `tpougy/instant-commands` no GitHub e fazer push da `main`.

### Fase 2 — Tornar o repo autocontido (ainda sem build)

- `tsconfig.json` próprio (copiar o conteúdo de `tsconfig.base.json` do amigo-secreto) e ajustar `tsconfig.readme.json`.
- `.env.example` próprio com `IC_TEST_APP_ID`, `IC_TEST_ADMIN_TOKEN`, `INSTANT_API_URI` (sugestão: trocar o
  prefixo `IC2_` por `IC_`, já que não há mais v1; atualizar `testes/helpers.ts`, README e scripts).
  `--env-file=.env` passa a ser o da raiz do repo novo.
- Substituir `testes/push-app-teste.sh` por um script autocontido (ex.: `scripts/push-test-app.ts` ou `.sh`)
  que chama `bunx --bun instant-cli@1.0.67 push` com `INSTANT_SCHEMA_FILE_PATH`/`INSTANT_PERMS_FILE_PATH`
  apontando para `testes/app/*`, sem imprimir tokens.
- Adicionar `.gitignore` (`node_modules`, `dist`, `.env`), `LICENSE` (MIT), `bun.lock`.
- Critério de saída: `bun install && bun run test` verde no repo novo (unitários + integração contra o
  app `instant-commands-teste-v2`, que pode ser reaproveitado: as credenciais estão no `.env` do amigo-secreto).

### Fase 3 — Build e empacotamento

O pacote publicado deve ser **JS + `.d.ts`**, não TS cru (Node não executa TS, e consumidores com outros
`tsconfig` quebrariam ao checar a fonte).

- Build com `tsc` (emitindo para `dist/`, com `declaration` e `declarationMap`), ou um bundler leve
  (`tsdown`/`bunup`) se o `tsc` puro der atrito. Preferir `tsc` pela simplicidade e por preservar a
  estrutura de arquivos (as entradas browser-safe dependem de não arrastar módulos do motor).
- **Entrada Svelte:** `svelte.svelte.ts` usa runes. Deve sair como **`dist/front/svelte.svelte.js`** (manter o
  sufixo `.svelte.js`), para que o `vite-plugin-svelte` do consumidor compile as runes. Não pré-compilar com o
  compilador do Svelte. Considerar a condição `"svelte"` no `exports`. **Validar** num app SvelteKit real (o
  `app/` do amigo-secreto) antes de publicar.
- `exports` com `types` + `import` (+ `default`) por entrada, apontando para `dist/`. `"files": ["dist", "README.md", "LICENSE"]`.
- Dependências:
  - `peerDependencies`: `@instantdb/core` e `@instantdb/admin` (`1.0.67`, faixa estreita, pela leitura de `_reactor.status`),
    `@instantdb/svelte` e `svelte@^5` como **opcionais** (`peerDependenciesMeta`). Decidir se `@instantdb/admin` é
    peer opcional (só para quem usa `/admin` e `/testing`). O ponto é o app e a lib compartilharem **a mesma
    instância** do SDK.
  - `dependencies`: `@standard-schema/spec`, `croner`.
- Excluir do build: `*.test.ts`, `src/engine/store-contract.ts` (importa `bun:test`), `testes/`.
- `package.json`: remover `"private": true`; adicionar `description`, `license`, `repository`, `homepage`,
  `bugs`, `keywords` (`instantdb`, `durable`, `workflow`, `commands`, `svelte`), `engines`, `sideEffects: false`
  (verificar: o `svelte` e o registro de `Register` não dependem de efeito colateral), `scripts.build`,
  `prepublishOnly` (build + test unitário).
- Verificações: `npm pack --dry-run` (conferir lista de arquivos), `publint` e `@arethetypeswrong/cli` no tarball;
  instalar o `.tgz` num projeto vazio e importar cada entrada em Bun **e** em Node; rodar o
  `browser-safety` também sobre o `dist/`.

### Fase 4 — Ajustes de README e API pública

- README: trocar o bloco "Status: lives in this repository as a private workspace package…" por instalação
  (`bun add instant-commands @instantdb/core @instantdb/admin`, + `@instantdb/svelte` para Svelte), requisitos
  (SDK `1.0.67`, testado contra instantdb-rust self-hosted), links do design para `docs/design/`, e a
  seção "Tests of this package" para o repo novo. Manter o exemplo compilado por `testes/tipos/readme.ts`.
- Remover nomes com `V2` da API pública (`CommandSpecV2`, `CommandStatusV2`, e internos `standardAttrsV2`,
  `StandardAttrsV2`) — mudança só de nome, antes do `1.0.0`. Opcional: traduzir comentários/nomes de teste
  em português para inglês (não bloqueia).
- `CHANGELOG.md` (iniciar no `0.1.0`).

### Fase 5 — CI e publicação

- GitHub Actions: em PR/push, `bun install --frozen-lockfile`, `tsc`, testes unitários, build, `publint`/`attw`.
- Publicação: workflow em tag `v*` publicando com **npm Trusted Publishing (OIDC) e provenance**. Como o
  Trusted Publishing é configurado no pacote já existente no npm, a **primeira** publicação (`0.1.0`) provavelmente
  é manual, pelo Thomaz (`npm login` + `npm publish --access public`); a configuração do publisher confiável vem
  depois. Confirmar o fluxo atual na documentação do npm.
- O executor **não publica sem confirmação explícita** do Thomaz.

### Fase 6 — O amigo-secreto passa a usar o npm (feita neste repo, `amigo-secreto`)

Pode ser feita por outro agente aqui; listar no handoff:

- Trocar `"instant-commands": "workspace:*"` pela versão publicada em `package.json` da raiz, `app/`, `worker/`, `pacotes/instant/`.
- Remover `pacotes/instant-commands/` e ajustar `worker/Dockerfile` (as linhas `COPY pacotes/instant-commands/...` e o `--filter instant-commands`).
- Remover o alvo `ic2` de `infra/instant/instant-cli.sh`, `IC2_*` de `infra/instant/instant-apps.sh` e `.env.example`.
- Atualizar `docs/README.md`, README raiz e referências a `pacotes/instant-commands` nos docs ativos (specs antigos ficam como histórico).
- Validar: `bun run test`, build do app, deploy do worker com `NODE_ENV=production`, e2e de produção.

## 6. Riscos e pontos de atenção

- **Svelte + runes no pacote**: o maior risco técnico de empacotamento (§Fase 3). Testar no app real.
- **Instância duplicada do SDK**: se o `@instantdb/core` da lib não for o mesmo do app, `init`/tipos e a leitura de
  `_reactor.status` podem divergir. Por isso peers, não dependências.
- **`_reactor.status`**: campo interno; qualquer upgrade do SDK exige rodar a suíte. Documentar no README a faixa suportada.
- **`process.env.NODE_ENV`** em `admin/init.ts`: ok em Bun/Node; não está nas entradas de browser (o teste de browser-safety garante).
- **Histórico**: o filter-repo leva só a pasta; commits que tocavam a lib e o app ao mesmo tempo aparecem só com a parte da lib (esperado).
- **Segredos**: nunca commitar `.env`; tokens de admin só em `.env` local ou secrets do GitHub.
- **Divergência durante a migração**: mudanças no amigo-secreto em `pacotes/instant-commands/` depois de `a53476b` precisam ser portadas.

## 7. Critérios de pronto

1. `tpougy/instant-commands` existe, com o histórico da pasta, README atualizado e CI verde.
2. `instant-commands@0.1.0` (ou o nome escolhido) publicado, instalável e importável em Bun e Node, com tipos
   resolvendo (`attw` limpo) e a entrada Svelte funcionando num app SvelteKit.
3. O amigo-secreto consome a versão do npm, sem `pacotes/instant-commands/`, com testes, deploy e e2e verdes.

---

## Status (2026-11-29)

Migração feita. A lib está em https://github.com/tpougy/instant-commands e publicada como
`instant-commands@0.1.0`. O amigo-secreto consome a versão do npm (Fase 6, branch
`chore/instant-commands-npm`): `pacotes/instant-commands/` saiu, os Dockerfiles do worker e do mcp
instalam a lib do registry, e o alvo `ic2`/as variáveis `IC2_*` saíram da infra (o app
`instant-commands-teste-v2` continua no Instant, usado pelos testes do repo novo).
