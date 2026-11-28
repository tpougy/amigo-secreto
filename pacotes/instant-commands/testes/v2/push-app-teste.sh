#!/usr/bin/env bash
# Applies testes/v2/app/schema.ts and testes/v2/app/perms.ts to the test app (instant-commands-teste-v2).
set -euo pipefail
cd "$(dirname "$0")/../../../.."
export INSTANT_SCHEMA_FILE_PATH=pacotes/instant-commands/testes/v2/app/schema.ts
export INSTANT_PERMS_FILE_PATH=pacotes/instant-commands/testes/v2/app/perms.ts
exec infra/instant/instant-cli.sh ic2 push "$@"
