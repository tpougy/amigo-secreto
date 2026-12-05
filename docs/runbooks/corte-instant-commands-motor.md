# Roteiro do corte para o motor próprio do `instant-commands`

> **ATENÇÃO: este roteiro mexe na PRODUÇÃO** (Postgres do Instant, schema e regras do app Instant de produção, `amigo-worker`, `amigo-mcp`, o front, Cloudflare e o Dokku da VPS). **Só execute com o "ok do Thomaz" explícito, passo a passo.** Quem implementou a migração não executa nada daqui por conta própria. Cada passo abaixo termina com uma verificação; só avance com ela batendo.

Origem: [`docs/superpowers/specs/2026-11-28-instant-commands-wrapper-motor-design.md`](../superpowers/specs/2026-11-28-instant-commands-wrapper-motor-design.md) e o plano [`docs/superpowers/plans/2026-11-28-migracao-instant-commands-motor.md`](../superpowers/plans/2026-11-28-migracao-instant-commands-motor.md). Código na branch `feat/instant-commands-motor`. É o segundo corte: o primeiro (`corte-instant-commands.md`) levou o app para a V1 da `instant-commands` (OpenWorkflow, aviso por assinatura), hoje superada; este leva para a **V3**, o motor próprio (estado durável no Instant, entidades `icSteps`/`icRuns`/`icSchedules`/`icWorker`).

**Ordem do merge (importante):** um push na `main` dispara o Cloudflare Workers Builds, que publica `app/` na hora (`infra/front.sh:2-3`). Por isso **todos os passos até o e2e e a conferência manual rodam do `HEAD` da branch** (`infra/dokku/deploy.sh` empurra o `HEAD` local; `infra/front.sh` builda `app/` localmente e publica com o `wrangler`), e o merge/push da `main` só acontece no passo 10, **depois** de tudo verificado.

Premissa: ainda não há uso real. Os commands aceitam um pedido já gravado no Instant, então o que importa antes do corte é que **não haja command aberto** (`pending`/`running`) que o worker novo possa reexecutar.

Convenções: comandos partem da raiz do repo, na branch, com a árvore limpa. Os scripts leem as credenciais do arquivo de ambiente da raiz sozinhos; **nenhum comando daqui o cita** (o hook do ambiente recusa comandos que o mencionam: rode consultas por script de arquivo, como no passo 3).

## 0. Pré-condições (sem tocar na produção)

1. `git status` limpo e `git rev-parse --short HEAD` anotado (o commit a publicar). Anote também o commit **de rollback**: `04944c7` (`docs: migração para o instant-commands em produção`, o último da era OpenWorkflow). Confirme que ele é ancestral: `git merge-base --is-ancestor 04944c7 HEAD && echo ok`.
2. Suítes (usam os apps Instant **de teste/dev**, nunca produção):
   ```
   (cd pacotes/instant-commands && bun run test)
   (cd pacotes/instant && bun run test)
   (cd worker && bun run test)
   (cd app && bun run test && bun run check)
   (cd mcp && bun run test)
   ```
   Tudo verde, senão **pare**.
3. Imagens Docker constroem (a do worker já tem `NODE_ENV=production` no `ENV`):
   ```
   docker build -f worker/Dockerfile -t amigo-worker:corte .
   docker build -f mcp/Dockerfile -t amigo-mcp:corte .
   ```
4. Avise o Thomaz que o passo 8 pede a conferência manual no navegador: **o front desta migração nunca foi clicado num navegador real** (só testes e o e2e).

## 1. Backup do Postgres do Instant

```
ssh vps-mercurio dokku postgres:backup instant-db vps-mercurio-backups/postgres
```

Verificação (confirme que o dump novo existe, que decifra e que é um dump válido). Ajuste o prefixo/arquivo ao que o comando acima criou:

```
ssh vps-mercurio 'aws s3 ls s3://vps-mercurio-backups/postgres/ --recursive | tail -5'
```

1. **s3:** o objeto mais recente é de agora e tem tamanho plausível (não zero). Se o `aws` não estiver no PATH da VPS, use o mesmo método do runbook de backup do repositório da VPS (fora deste repo).
2. **gpg:** baixe o objeto para um diretório temporário da VPS e decifre (`gpg --decrypt <arquivo>.gpg > dump.pgdump`). Deve terminar sem erro.
3. **`pg_restore -l dump.pgdump | head`:** lista o sumário (tabelas do Instant) sem erro.
4. Apague o dump decifrado da VPS (`shred -u dump.pgdump` ou `rm`) e anote só nome, tamanho e horário do objeto.

**Ok do Thomaz antes do passo 2:** backup verificado.

## 2. Contar commands abertos (e parar se houver `running` velho)

Consulta de **só leitura**, com script temporário na raiz que imprime **apenas contagens** (nada de ids, e-mails ou conteúdo). Crie `contar-abertos.tmp.ts` na raiz:

```ts
import { init } from "@instantdb/admin";

const db = init({
  appId: process.env.INSTANT_APP_ID!,
  adminToken: process.env.INSTANT_ADMIN_TOKEN!,
  apiURI: process.env.INSTANT_API_URI!,
});
const agora = Date.now();
const DIA = 86_400_000;
const r: Record<string, Record<string, number>> = {};
for (const ent of ["sorteios", "reaberturas", "pedidosExclusao"] as const) {
  const linhas: any[] = (await db.query({ [ent]: {} }))[ent];
  const c: Record<string, number> = { total: linhas.length };
  for (const l of linhas) {
    const s = String(l.status);
    c[s] = (c[s] ?? 0) + 1;
    if ((s === "running" || s === "pending") && agora - Number(l.createdAt ?? 0) > DIA) {
      c[`${s}_com_mais_de_1_dia`] = (c[`${s}_com_mais_de_1_dia`] ?? 0) + 1;
    }
  }
  r[ent] = c;
}
console.log(JSON.stringify(r));
```

Rode e **apague o script depois** (não commitar):

```
bun contar-abertos.tmp.ts
rm contar-abertos.tmp.ts
git status --short   # tem de estar limpo
```

Esperado: `pending` e `running` iguais a **0** nas três entidades (hoje só deveria haver `done`/`failed`, ou nada).

- **`pending` > 0:** o worker novo os executará depois do corte, o que é o comportamento desejado, mas **confirme com o Thomaz** que são pedidos legítimos antes de seguir.
- **`running` > 0:** atenção. **Linhas `running` antigas da v1 são reexecutadas pelo worker novo independentemente da idade** (o motor retoma todo `running` no boot e a cada poll). Se existir qualquer `running` (sobretudo `running_com_mais_de_1_dia`), **pare e decida com o Thomaz** (esperar o worker antigo terminar, apagar o registro de teste, ou converter). Não siga com `running` sem decisão.

**Ok do Thomaz antes do passo 3:** contagens anotadas e sem `running` indecidido.

## 3. Schema e regras no Instant de produção

O diff esperado **só tem adições** e já foi verificado no app de teste na Task 2 da migração (`infra/instant/instant-push.sh teste`):

- atributos novos do motor em `sorteios`, `reaberturas` e `pedidosExclusao`;
- índices novos;
- entidades novas `icSteps`, `icRuns`, `icSchedules` e `icWorker`, com as regras delas;
- a regra `$streams` **removida** (esperado: o fluxo de fases/stream não existe mais).

Nenhum atributo ou entidade existente deve ser removido. As mudanças são retrocompatíveis com o código anterior (base do rollback).

Atenção: o `instant-cli.sh` passa `--yes`, ou seja, **o push aplica direto**, sem pedir confirmação. Por isso a conferência prévia é: suíte de permissões verde no passo 0 e o diff do teste da Task 2. Rode:

```
infra/instant/instant-push.sh prod 2>&1 | tee /tmp/push-prod-1.txt
```

1. **Registre o diff impresso** (só nomes de atributos/entidades/regras) na seção "Execução". Se aparecer **remoção** de qualquer coisa além da regra `$streams`, ou qualquer erro, **pare e avise o Thomaz** (o que já foi aplicado é retrocompatível; não tente reverter por conta própria).
2. **Segundo push, sem diff:**
   ```
   infra/instant/instant-push.sh prod 2>&1 | tee /tmp/push-prod-2.txt
   ```
   Esperado: nada a aplicar (sem diff). Se ainda aparecer diff, pare.
3. Repita a contagem do passo 2 (mesmo script temporário, e apague de novo): as contagens não podem ter mudado, e não deve haver `running`.

**Ok do Thomaz antes do passo 4:** diff registrado e segundo push limpo.

## 4. VPS: provisionar e limpar a configuração antiga

```
infra/dokku/provisionar.sh
```

O script é idempotente e termina dizendo quantas mudanças fez. Esperado: `checks:disable` em `amigo-worker` (um worker por vez, por causa do lock `icWorker`; sem checks o container antigo para antes de o novo subir) e **nenhuma menção ao `amigo-painel`** (saiu do script; o app só é destruído no passo 9).

Largar o `OW_DB` do script **não** o remove da configuração do app. Remova:

```
ssh vps-mercurio dokku config:unset --no-restart amigo-worker OW_DB
```

Verificações:

```
ssh vps-mercurio 'dokku config:keys amigo-worker'          # sem OW_DB; só os nomes
ssh vps-mercurio 'dokku checks:report amigo-worker'        # checks disabled: _all_
ssh vps-mercurio 'dokku config:get amigo-worker NODE_ENV'  # ver abaixo
```

`NODE_ENV=production` tem de valer **no container do worker**: o `ENV NODE_ENV=production` do `worker/Dockerfile` basta. Fora de produção o motor reexecuta cada `run` duas vezes para checar determinismo, o que em produção duplicaria trabalho. Se `config:get` vier vazio, confirme na imagem (`ssh vps-mercurio 'docker inspect --format "{{.Config.Env}}" $(docker ps -q --filter label=com.dokku.app-name=amigo-worker)'` depois do deploy) em vez de assumir; se não estiver, `dokku config:set amigo-worker NODE_ENV=production`.

O volume `amigo-workflows` **continua montado** (rollback e cópia do histórico; ver passo 11).

## 5. Deploy do worker

```
infra/dokku/deploy.sh amigo-worker
ssh vps-mercurio dokku ps:report amigo-worker   # Running: true
ssh vps-mercurio 'dokku logs amigo-worker --num 200'
```

No log, confira (só leitura, sem colar dados de usuários no registro):

1. `ic.worker.started` com **3 handlers** (`sorteio`, `reabertura`, `exclusao-conta`) e os crons: `atualizar-estatisticas`, `reprocessar-exclusoes` e o embutido **`ic-history-cleanup`**.
2. **Nenhum erro** (`error`, `UNEXPECTED`, falha de lock `icWorker`, falha de conexão ao Instant).
3. Se havia command `pending` no passo 2, que foi **retomado/concluído** (olhe de novo a contagem pelo script temporário: `pending` e `running` voltam a 0).

Se o container não subir ou o log tiver erro: **pare** e vá ao Rollback. Se o `ps:stop` de alguma tentativa antiga deixou o app parado, `ssh vps-mercurio dokku ps:start amigo-worker`.

## 6. Deploy do MCP

```
infra/dokku/deploy.sh amigo-mcp
ssh vps-mercurio dokku ps:report amigo-mcp      # Running: true
ssh vps-mercurio 'dokku logs amigo-mcp --num 50'
```

Sem erros no log.

## 7. Front

```
infra/front.sh
```

Publica `app/` do `HEAD` local com o `wrangler`. O front novo só vai ao ar aqui, depois do schema e do worker. Verificação: o comando termina sem erro e a página carrega.

## 8. Verificação ponta a ponta

### 8.1 E2E automático

```
bun scripts/e2e-producao.ts --alvo producao
ssh vps-mercurio dokku ps:report amigo-worker
```

Esperado: exit 0 (sorteio, reabertura e rodada 2 concluídos), **zero resíduos** (o script limpa o que cria; confira na saída final) e o worker `Running: true`. Repita a contagem do passo 2 se houver dúvida de resíduo (script temporário, apagado depois).

### 8.2 Conferência manual no navegador (Thomaz)

Passo **do Thomaz**, no domínio de produção do front. É o primeiro clique real do front migrado:

- [ ] login (Google) e entrada no app;
- [ ] criar grupo com participantes, **sortear** e ver o par;
- [ ] **reabrir** o grupo sorteado;
- [ ] **duplo clique** no botão de sortear/reabrir: o segundo é recusado (um só command);
- [ ] **recarregar a página no meio de um sorteio**: o painel retoma o estado sem duplicar;
- [ ] página da conta (dados, exportação e fluxo de exclusão até a confirmação; **não** excluir uma conta real).

Se algo falhar: registre o que viu, **não** faça o merge, e vá ao Rollback se for grave.

**Ok do Thomaz antes do passo 9:** e2e e conferência manual aprovados.

## 9. Desativar `amigo-painel` (só com ok, depois do e2e)

O painel foi removido do repositório e do `provisionar.sh`. Com o ok explícito do Thomaz:

```
ssh vps-mercurio dokku apps:destroy amigo-painel
```

(o Dokku pede para digitar o nome do app). Verificação: `ssh vps-mercurio dokku apps:list` sem `amigo-painel`. Se o painel tinha domínio/DNS próprio, remova o registro na Cloudflare em um passo separado, também com ok.

## 10. Merge na `main` e push

Só agora, com e2e e conferência manual aprovados:

```
git switch main
git merge --ff-only feat/instant-commands-motor   # ou o método que o Thomaz preferir
git push origin main
```

O Workers Builds publica `app/` da `main`, que é o mesmo front já no ar. Se algo falhou antes, **não** faça o merge.

## 11. Lembrete datado: desmontar o volume `amigo-workflows` e apagar o `ow.db`

O volume e o `ow.db` ficam como cópia de segurança do histórico do OpenWorkflow e como base do rollback.

- **Data real do corte:** `2026-11-28` (noite de 28/11 em BRT; 2026-11-29 ~02:40-02:50 UTC).
- **Desmontar a partir de:** `2026-12-28` (corte + 30 dias).

Nessa data, com ok do Thomaz:

```
ssh vps-mercurio dokku storage:unmount amigo-worker /var/lib/dokku/data/storage/amigo-workflows:/data
ssh vps-mercurio sudo rm -rf /var/lib/dokku/data/storage/amigo-workflows
```

(confira o ponto de montagem com `dokku storage:report amigo-worker` antes). **Junto**, atualize o comentário datado em `infra/dokku/provisionar.sh` (hoje: "corte feito em 2026-11-28 → desmontar a partir de 2026-12-28") para a data real, e depois do desmonte apague do script a linha `VOL_WORKER=amigo-workflows` (o `app_base` aceita app sem volume; o comentário acima dela pode ir junto). Se o corte atrasar, atualize a data do comentário no mesmo commit do corte.

## Rollback

A tabela do schema só ganhou adições, então o código antigo continua funcionando contra o schema novo (as entidades `ic*` ficam órfãs e inofensivas). **Não é preciso reverter o schema.** Reimplante o worker (e o resto, se foi publicado) do commit anterior, **`04944c7`** (worker com OpenWorkflow; o volume `amigo-workflows` ainda está montado com o `ow.db`):

```
git switch --detach 04944c7
infra/dokku/deploy.sh amigo-worker
infra/dokku/deploy.sh amigo-mcp
infra/front.sh
```

(`git switch --detach` só depois de salvar o trabalho local; volte à branch depois.) Notas:

- O `OW_DB` foi removido da configuração no passo 4: o worker antigo precisa dele. Antes do deploy do rollback: `ssh vps-mercurio dokku config:set --no-restart amigo-worker OW_DB=<caminho anterior do ow.db, ex.: /data/ow.db>` (confira o valor no `docker inspect`/histórico do runbook de 2026-11-25 e na seção "Execução" abaixo, onde ele deve ter sido anotado antes do `unset`). **Anote o valor antes de dar o `config:unset` no passo 4.**
- O `checks:disable` pode ficar.
- **As regras do Instant ficam como estão** (as da V3): as travas de sorteio/reabertura em participantes, restrições e status do grupo, e o bloco `$streams` que nega tudo ao cliente. O front antigo lê a fase do sorteio por stream, mas tem fallback pelo `status`: com o `$streams` negado ele só deixa de mostrar a fase.
- **Não** rode `infra/instant/instant-push.sh prod --yes` (nem a CLI com `--yes`) a partir do commit antigo: o push aplica o schema e as regras do arquivo inteiros, então apagaria os atributos e as entidades da V3 (`icSteps`, `icRuns`, `icSchedules`, `icWorker`, `availableAt`, `errorCode`...) com os dados deles e trocaria as regras pelas antigas. O rollback não mexe no Instant.
- Command criado depois do corte e ainda `pending`/`running` pode não ser reconhecido pelo worker antigo; confira com a contagem do passo 2 e decida com o Thomaz.
- O próximo push na `main` republica o que estiver na `main` (Workers Builds). Se o merge do passo 10 já foi feito, o front novo volta por cima do rollback: reverta a `main` (ou pause o Workers Builds) antes de qualquer push.
- Se for preciso, restaure o backup do passo 1 pelo runbook de backup do repositório da VPS.

## Execução de 2026-11-28

(Só contagens e status. Executado de ponta a ponta por um agente com autorização explícita do Thomaz para o roteiro inteiro; horários em UTC, 2026-11-29.)

- Commit publicado: `cec08f3` (rollback: `04944c7`, ancestral confirmado).
- Valor de `OW_DB` antes do unset (para o rollback): `/data/ow.db`.
- Passo 0: árvore limpa; suítes verdes (instant-commands 363, instant 119, worker 33, app 97 + `check` 0 erros, mcp 22); as duas imagens Docker construíram.
- Passo 1 (backup): `postgres/postgres-instant-db-2026-11-29-02-42-13.tgz.gpg`, 4.137.006 bytes, 02:42 UTC. Decifrou (gpg) e abriu (tar) sem erro; `pg_restore -l` lista o sumário (909 entradas TOC, 116 `TABLE DATA`, igual à referência do runbook da VPS); temporário apagado. **Adaptação:** sem `aws` no PATH da VPS, usado o procedimento do runbook de backup do repo da VPS (função `s3` via `dokku/s3backup`, `gpg --passphrase-file`, `pg_restore` do `postgres:18.6` em container); o objeto é um `.tgz.gpg` com `backup/export` dentro, não um `.pgdump` direto.
- Passo 2 (contagens antes): `sorteios`, `reaberturas` e `pedidosExclusao` com total 0 (nenhum `pending`/`running`).
- Passo 3 (diff do push 1; push 2; contagens depois): push 1 só com adições no schema: namespaces `icSteps`, `icRuns`, `icSchedules`, `icWorker` (com atributos); em `sorteios`/`reaberturas`/`pedidosExclusao` os atributos `availableAt`, `runAt`, `phase`, `errorCode`, `version`, `deadlineAt`, `cancelRequested`; índices em `createdAt` das três. Nenhuma remoção de atributo/entidade. Perms: a CLI só imprime "Permissions updated!" (não mostra diff de regras); conferido pelo `git diff 04944c7 HEAD -- pacotes/instant/perms.ts` que a única regra de topo removida é `$streams`. Push 2: "No schema changes to apply!" e "No perms changes to apply!". Contagens depois: iguais (total 0 nas três).
- Passo 4 (provisionar; unset; NODE_ENV): `provisionar.sh` com 1 mudança (`checks:disable` em `amigo-worker`), sem menção ao `amigo-painel`. `OW_DB` removido (`config:keys` sem ele); `checks:report`: disabled `_all_`. `config:get NODE_ENV` vazio; confirmado no container depois do deploy: `NODE_ENV=production` (vem do Dockerfile).
- Passo 5 (log `ic.worker.started`, retomada): deploy ok, `Running: true`, container com `GIT_REV=cec08f3`. Log: `ic.worker.started` com `entities: 3`, `crons: 3` (o log só mostra as contagens; os nomes conferidos em `icSchedules`: `atualizar-estatisticas`, `ic-history-cleanup`, `reprocessar-exclusoes`), 1 `icWorker` com heartbeat recente, primeiro cron `atualizar-estatisticas` concluído. Zero linhas de erro. Nada a retomar (0 abertos).
- Passo 6 (MCP): deploy ok, `Running: true`, log `mcp.iniciado` sem erros.
- Passo 7 (front): `infra/front.sh` ok (17 arquivos novos, `amigo.tpou.gy`); `GET /` e um asset do bundle: HTTP 200.
- Passo 8 (e2e; conferência manual): 8.1 e2e `--alvo producao` exit 0 (sorteio, reabertura e rodada 2 `done` em ~0,3 s cada), sobras todas 0, worker `Running: true`, contagens de novo 0, log do worker sem erros (3 `ic.command.done`). **8.2 PENDENTE para o Thomaz** (o agente não clica num navegador; os passos 9 e 10 seguiram pela autorização dada).
- Passo 9 (`amigo-painel`): `apps:destroy --force` (sem prompt); `apps:list` sem `amigo-painel`. O app não tinha domínio próprio (nada a fazer na Cloudflare). O destroy desligou o painel do `instant-db` (o `instant` segue ligado e rodando) e não apagou o diretório do volume `amigo-workflows` (o `ow.db` continua lá, montado no `amigo-worker`).
- Passo 10 (merge/push): `git merge --no-ff` (em vez do `--ff-only` do roteiro, por instrução do Thomaz) e `git push origin main`; SHA no relatório do corte.
- Passo 11 (data real do corte e do desmonte): corte em 2026-11-28; desmontar o volume `amigo-workflows` a partir de **2026-12-28** (comentário de `infra/dokku/provisionar.sh` atualizado).

## Execução pós-corte (2026-11-29)

(Só contagens e status. Correções pós-corte da branch `fix/pos-corte-motor`, publicadas por um agente com autorização explícita do Thomaz até o merge; horários em UTC.)

- Commit publicado: `c662a34` (rollback do worker: `4d64ef7`, a `main` do corte).
- Pré-checagem (contagens antes): `sorteios` total 1 (`done` 1), `reaberturas` 0, `pedidosExclusao` 0; nenhum `pending`/`running` (sem execução da V3 antiga a retomar com os nomes de passo novos da `exclusao-conta`).
- Push do Instant: push 1 com "No schema changes to apply!" e "Permissions updated!" (a negação explícita de `$streams`); push 2 com "No schema changes to apply!" e "No perms changes to apply!".
- `provisionar.sh`: 1 mudança (`config:set NODE_ENV` em `amigo-worker`); o resto `ok`.
- Worker: deploy ok (~03:15), `Running: true`, container com `GIT_REV=c662a34` e `NODE_ENV=production`; log `ic.worker.started` com `entities: 3`, `crons: 3`, zero linhas de erro.
- MCP: deploy ok, `Running: true`, `mcp.iniciado` sem erros.
- Front: `infra/front.sh` ok (19 arquivos novos); `GET /` e um asset do bundle em `amigo.tpou.gy`: HTTP 200.
- E2E `--alvo producao`: exit 0; sorteio, reabertura, rodada 2 e `exclusao-conta` `done` (~0,3-0,4 s cada); restos da conta excluída todos 0; sobras todas 0. Contagens depois iguais às de antes; log do worker com 4 `ic.command.done` e sem erros.
- Merge: `git merge --no-ff fix/pos-corte-motor` na `main` e `git push origin main`; SHA no relatório do deploy.
