#!/usr/bin/env bash
# 排程備份（NAS 的 cron 呼叫）：還原切換進行中或未完成（<DATA_ROOT>.MAINTENANCE 存在）時不備份。
#   0 3 * * * cd /path/to/deploy && ./backup-cron.sh >> /volume1/stat-tutor/backup.log 2>&1
# 應用層維護鎖（tutor/MAINTENANCE）存在時，backup.js 本身也會拒絕。
set -euo pipefail
cd "$(dirname "$0")"
DATA_ROOT=${DATA_ROOT:-$(sed -n 's/^DATA_ROOT=//p' .env | tail -1)}
DATA_ROOT=${DATA_ROOT%/}
if [ -e "$DATA_ROOT.MAINTENANCE" ]; then
  echo "$(date -u +%FT%TZ) 略過備份：還原切換進行中或未完成（$DATA_ROOT.MAINTENANCE）"
  exit 1
fi
exec ${DOCKER:-docker} compose --profile tools run --rm -T backup
