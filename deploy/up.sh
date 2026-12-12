#!/usr/bin/env bash
# 受支援的啟動與更新方式（取代直接 docker compose up）。在 deploy/ 目錄以 sudo 執行：
#   sudo ./up.sh --init            首次部署：建立三個空資料庫後啟動
#   sudo ./up.sh [--build]         啟動或更新（其餘參數原樣交給 docker compose up -d）
# 與排程備份、還原切換共用互斥鎖；部署維護鎖（$LOCK_ROOT/MAINTENANCE）存在時拒絕。
# 環境變數（CI 用）：DOCKER_COMPOSE（預設 docker compose）
set -uo pipefail
cd "$(dirname "$0")" || exit 1
. ./ops-lock.sh
DC=${DOCKER_COMPOSE:-docker compose}

ops_acquire up || exit 1
if [ -e "$MAINT" ]; then
  echo "拒絕啟動：還原切換進行中或未完成（$MAINT）"
  sed 's/^/  /' "$MAINT" 2>/dev/null
  echo "請依 deploy/README.md「還原切換失敗時的人工復原」處理後再啟動。"
  exit 1
fi
if [ "${1:-}" = --init ]; then
  shift
  $DC --profile tools run --rm -T backup node --disable-warning=ExperimentalWarning scripts/init-db.js || { echo "init-db 失敗"; exit 1; }
fi
$DC up -d "$@"
