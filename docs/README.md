# Onde está cada coisa

Os `docs/superpowers/specs` e `plans` são registros datados e podem citar caminhos antigos; vale o mapa abaixo.

## Mapa

| Pasta | O que tem | Quando mexer |
|---|---|---|
| `app/` | SPA SvelteKit (`@instantdb/svelte`), publicada no Worker `amigo-secreto` | Telas e fluxos do site |
| `worker/` | Worker do instant-commands (motor próprio, estado no Instant): sorteio, reabertura e exclusão de conta (`amigo-worker`) | Regras que rodam no servidor |
| — | A biblioteca `instant-commands` vem do npm (`instant-commands@0.1.0`, versão fixa); código, README e testes em https://github.com/tpougy/instant-commands | Mudança na lib: nova versão lá, e subir a versão aqui |
| `mcp/` | Servidor MCP (fastmcp + Google) que age como o usuário logado (`amigo-mcp`) | Ferramentas do assistente de IA |
| `pacotes/instant/` | Schema, regras e testes de permissão (fonte da verdade do Instant) | Mudar dados ou regras |
| `pacotes/dominio/` | Lógica pura: código do grupo, sorteio, campos de perfil, temas | Regras de negócio sem I/O |
| `infra/dokku/` | `provisionar.sh` e `deploy.sh` dos apps `amigo-*` | Criar ou publicar apps na VPS |
| `infra/instant/` | Apps, schema/regras, origens e Google OAuth do Instant | Mudar o Instant |
| `infra/front.sh` | Deploy manual do front | Se o Workers Builds falhar |
| `scripts/` | Operação: `dev.ts` (`bun run dev`), `codigo-magico`, `e2e-producao.ts`, `colisao-codigos.ts`, `seed/` | Dia a dia |
| `docs/` | Esta pasta, `ideias.md`, handoff do Google, spikes e `superpowers/` (specs e planos) | Documentação |
| `wrangler.jsonc` (raiz) | Config do Worker do front; o Workers Builds usa a raiz | Quase nunca |

## Versões do instant-commands: V1 e V2 superadas, V3 em vigor

Vale só a **V3**. Qualquer documento que proponha a V1, a V2, o modo webhook ou a escolha do modo de aviso (`trigger`) é registro histórico. Não implemente a partir dele.

| Versão | O que era | Documentos | Situação |
|---|---|---|---|
| **V1** | Runner sobre o OpenWorkflow (SQLite). O worker era avisado de commands novos por um modo configurável: **webhook** do Instant (o padrão do design) ou **assinatura** (`trigger: { type: "subscription" }`, o modo que foi a produção em 2026-11-25) | spec e plano `2026-11-25-instant-commands*`, `2026-11-25-migracao-instant-commands*`, `docs/ideias/instant-openworkflow.md`, `docs/ideias/migracao-instant-commands.md`, `docs/runbooks/corte-instant-commands.md` | **Superada.** Saiu de produção em 2026-11-28 e o código foi removido |
| **V2** | API "à la Convex" ainda sobre o OpenWorkflow, com o modo de aviso escolhido por `IC_TRIGGER` / `WEBHOOK_URL` (assinatura ou webhook) | spec `2026-11-27-instant-commands-v2-design.md` | **Superada** antes de ser implementada |
| **Webhook** | Proposta de cada worker receber um POST assinado do Instant por command criado, com domínio, proxy e regra de nginx por projeto | `docs/propostas/plataforma-workflows-webhook.md`, `docs/spikes/hairpin-webhook.md` | **Superada.** O spike e o e2e funcionaram, mas o modo nunca foi a produção e não existe na V3 |
| **V3** | Wrapper dos SDKs do Instant + **motor durável próprio**, com estado no Instant (`icSteps`, `icRuns`, `icSchedules`, `icWorker`). Sem OpenWorkflow, sem webhook e sem opção de `trigger` | spec `2026-11-28-instant-commands-wrapper-motor-design.md`, planos `2026-11-28-instant-commands-motor.md` e `2026-11-28-migracao-instant-commands-motor.md`, `docs/runbooks/corte-instant-commands-motor.md`, `docs/propostas/instant-commands-repo-proprio-npm.md` | **Em vigor.** Em produção desde 2026-11-28; publicada no npm como `instant-commands@0.1.0` |

Na V3, descobrir trabalho novo é assunto interno do motor, não uma escolha do app: ele consulta o Instant ao subir, mantém uma assinatura dos `pending`, faz uma consulta periódica (pega agendados, backoffs e o que a assinatura perder) e reassina de tempos em tempos. Não há endereço HTTP do worker, `WEBHOOK_URL` nem `IC_TRIGGER`.

**Nomenclatura nos registros antigos:** os documentos e o código escritos durante a construção do motor (2026-11-28) chamam a V3 de "v2" (por exemplo, o app de teste `instant-commands-teste-v2`, a pasta `testes/v2/` e o prefixo `IC2_`). Esses nomes de recurso ficaram como estão; no texto, "v2 do motor" = V3.

## Fluxos do dia a dia

Tudo a partir da raiz. O `.env` fica só na raiz (modelo em `.env.example`).

```bash
# Rodar local: front + worker contra o app de desenvolvimento (amigo-secreto-dev), nunca produção
bun install
bun run dev

# Testar (todos os pacotes, em série; usam o app Instant de teste)
bun run test

# Front: push na main publica sozinho (Workers Builds). Manual:
infra/front.sh

# Worker ou MCP
infra/dokku/deploy.sh <amigo-worker|amigo-mcp>
infra/dokku/provisionar.sh        # cria os apps (idempotente)

# Schema ou regras: primeiro teste, depois prod
infra/instant/instant-push.sh teste
infra/instant/instant-push.sh prod
infra/instant/instant-origens.sh  # origens autorizadas do OAuth

# E2E em produção (limpa o que cria, inclusive os icSteps dos commands)
bun scripts/e2e-producao.ts
# E2E no app de dev, com um worker local que o script sobe e para (não toca a produção)
bun run e2e:dev

# Apps Instant de teste/dev: contagens por namespace e limpeza de sobras (nunca produção)
bun run limpar-apps-teste <teste|dev>            # só lista
bun run limpar-apps-teste <teste|dev> --apagar   # apaga o que a lista marca como "sai"

# Seed (padrão: app de teste)
bun scripts/seed/seed.ts scripts/seed/exemplo.json [--app teste|prod]

# Google OAuth (site e MCP a partir dos JSONs do Google)
infra/instant/google-oauth.sh

# Código mágico (só em desenvolvimento; em produção o login é só Google)
scripts/codigo-magico <email>
```

Logs do worker: `ssh vps-mercurio 'dokku logs amigo-worker --num 100'`. Passos do Google: `docs/handoff-google-oauth.md`.

## Produção

- Front: https://amigo.tpou.gy (Worker `amigo-secreto`, deploy por push na `main`; reserva https://amigo-secreto.thomaz-pougy.workers.dev).
- MCP: https://amigo-mcp.app.tpou.gy/mcp
- Instant: https://instant.tpou.gy
- Dokku (VPS `vps-mercurio`): `amigo-worker` e `amigo-mcp`.
- Login só com Google (`PUBLIC_LOGIN_MAGIC=off`).

## Segredos e onde guardá-los

Nenhum valor mora no repositório. O `.env` local não vai para o git.

| Segredo | Onde vive hoje | Guardar |
|---|---|---|
| Admin token do Instant, produção | `/root/instant-apps/amigo-secreto.env` na VPS, `.env` local e `dokku config` dos apps `amigo-worker` e `amigo-mcp` (ao trocar o token, atualize todos) | Bitwarden (obrigatório) |
| Admin token do Instant, teste | `/root/instant-apps/amigo-secreto-teste.env` na VPS e `.env` local | Bitwarden (obrigatório) |
| Admin token do Instant, desenvolvimento | `/root/instant-apps/amigo-secreto-dev.env` na VPS e `.env` local (`infra/instant/instant-apps.sh` regrava as 7 variáveis do Instant) | Bitwarden (obrigatório) |
| Google OAuth do site (client ID e secret) | Registrado no Instant (app de produção) | Bitwarden (obrigatório) |
| Google OAuth do MCP (client ID e secret) | `dokku config` do `amigo-mcp` | Bitwarden (obrigatório) |
| `app_id` do Instant | `.env` e `app/.env.production` | Público; anote junto dos tokens |
| `SORTEIO_SEGREDO` | `dokku config` do `amigo-worker` | Opcional (perder só impede reproduzir sorteios antigos) |
| `MCP_ENCRYPTION_KEY`, `MCP_JWT_KEY` | `dokku config` do `amigo-mcp` | Opcional (perder obriga usuários do MCP a reconectar) |
| Token da API do Workers Builds, login do wrangler | Cloudflare / máquina local | Não precisa (recriáveis) |

Consultar os tokens do Instant na VPS (Thomaz):

```bash
ssh vps-mercurio 'cat /root/instant-apps/amigo-secreto.env /root/instant-apps/amigo-secreto-teste.env /root/instant-apps/amigo-secreto-dev.env; echo'
```
