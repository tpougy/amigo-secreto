#!/usr/bin/env bash
# Garante os apps Instant (produção e teste) e grava as credenciais em .env.
# Idempotente. Não imprime tokens.
set -euo pipefail
cd "$(dirname "$0")/../.."

HOST=vps-mercurio
NOVO=~/pessoal/vps/bin/instant-new-app

for nome in amigo-secreto amigo-secreto-teste instant-commands-teste instant-commands-teste-v2 amigo-secreto-dev; do
  if ! ssh "$HOST" test -e "/root/instant-apps/$nome.env"; then
    "$NOVO" "$nome" >/dev/null
  fi
done

le() { # le <nome> <chave>
  ssh "$HOST" "grep -m1 '^$2=' /root/instant-apps/$1.env" | cut -d= -f2-
}

umask 077
# Managed keys are (re)written; every other existing line of .env is preserved.
gerenciadas='^\(INSTANT_API_URI\|INSTANT_APP_ID\|INSTANT_ADMIN_TOKEN\|INSTANT_TEST_APP_ID\|INSTANT_TEST_ADMIN_TOKEN\|IC_TEST_APP_ID\|IC_TEST_ADMIN_TOKEN\|IC2_TEST_APP_ID\|IC2_TEST_ADMIN_TOKEN\|INSTANT_DEV_APP_ID\|INSTANT_DEV_ADMIN_TOKEN\)='
{
  echo "INSTANT_API_URI=https://instant.tpou.gy"
  echo "INSTANT_APP_ID=$(le amigo-secreto app_id)"
  echo "INSTANT_ADMIN_TOKEN=$(le amigo-secreto admin_token)"
  echo "INSTANT_TEST_APP_ID=$(le amigo-secreto-teste app_id)"
  echo "INSTANT_TEST_ADMIN_TOKEN=$(le amigo-secreto-teste admin_token)"
  echo "IC_TEST_APP_ID=$(le instant-commands-teste app_id)"
  echo "IC_TEST_ADMIN_TOKEN=$(le instant-commands-teste admin_token)"
  echo "IC2_TEST_APP_ID=$(le instant-commands-teste-v2 app_id)"
  echo "IC2_TEST_ADMIN_TOKEN=$(le instant-commands-teste-v2 admin_token)"
  echo "INSTANT_DEV_APP_ID=$(le amigo-secreto-dev app_id)"
  echo "INSTANT_DEV_ADMIN_TOKEN=$(le amigo-secreto-dev admin_token)"
  if [ -f .env ]; then grep -v "$gerenciadas" .env || true; fi
} > .env.tmp
mv .env.tmp .env
echo "ok: .env atualizado"
# confere que as 11 variáveis gerenciadas têm valor (sem imprimir valores)
validas=$(grep -c "${gerenciadas%=}=.\+" .env || true)
echo "variáveis preenchidas: $validas/11"
[ "$validas" = 11 ]
