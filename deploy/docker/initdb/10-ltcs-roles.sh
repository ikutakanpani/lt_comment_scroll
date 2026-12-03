#!/bin/bash
# LT Comment Scroll v2 — DB のロールと DB を作る（postgres のコンテナの初回の起動で 1 回だけ。compose.yaml）
# 仕様: doc/v2/05_database.md §5.1（本番の lt では、スーパーユーザが同じ SQL を 1 回だけ実行する）
set -euo pipefail
: "${LTCS_OWNER_PASSWORD:?LTCS_OWNER_PASSWORD が要ります}"
: "${LTCS_APP_PASSWORD:?LTCS_APP_PASSWORD が要ります}"
: "${LTCS_SYSTEM_PASSWORD:?LTCS_SYSTEM_PASSWORD が要ります}"
psql -v ON_ERROR_STOP=1 --username "${POSTGRES_USER:-postgres}" --dbname postgres \
  -v owner_pw="$LTCS_OWNER_PASSWORD" -v app_pw="$LTCS_APP_PASSWORD" -v system_pw="$LTCS_SYSTEM_PASSWORD" <<'SQL'
CREATE ROLE ltcs_owner  LOGIN PASSWORD :'owner_pw';
CREATE ROLE ltcs_app    LOGIN PASSWORD :'app_pw';
CREATE ROLE ltcs_system LOGIN PASSWORD :'system_pw' BYPASSRLS;
CREATE DATABASE ltcs OWNER ltcs_owner ENCODING 'UTF8' TEMPLATE template0;
SQL
