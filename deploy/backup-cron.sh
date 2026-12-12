#!/usr/bin/env bash
# 排程備份（NAS 的 cron 呼叫）：與 up.sh、還原切換共用互斥鎖；部署維護鎖存在時不備份。
#   0 3 * * * cd /volume1/stat-tutor/app/deploy && ./backup-cron.sh >> /volume1/stat-tutor/backup.log 2>&1
# backup.js 本身遇到部署或應用層維護鎖也會拒絕。
set -uo pipefail
cd "$(dirname "$0")" || exit 1
. ./ops-lock.sh
DC=${DOCKER_COMPOSE:-docker compose}
ops_acquire backup || { echo "$(date -u +%FT%TZ) 略過備份：另一個部署操作正在進行"; exit 1; }
if [ -e "$MAINT" ]; then
  echo "$(date -u +%FT%TZ) 略過備份：還原切換進行中或未完成（$MAINT）"
  exit 1
fi
$DC --profile tools run --rm -T backup
