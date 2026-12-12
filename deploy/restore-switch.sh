#!/usr/bin/env bash
# 還原切換：把整個資料目錄換成已驗證的還原目錄。在 deploy/ 目錄以 sudo 執行：
#   sudo ./restore-switch.sh <還原目錄>      （restore.js 的輸出，例如 /volume1/stat-tutor/restore/restored-<時間>）
#
# 服務是否停止以 Docker 的容器狀態為準（不看應用層租約）。步驟：
#   1. 預檢：取得部署操作互斥鎖（與 up.sh、排程備份共用）；還原目錄有 RESTORED.json 與三個資料庫；
#      與 DATA_ROOT 在同一個檔案系統；沒有未完成的切換
#   2. 建立部署維護鎖 $LOCK_ROOT/MAINTENANCE（資料目錄之外；唯讀掛進兩個服務）。從這一刻起，
#      執行中的服務對健康檢查以外的請求一律回 503，服務也無法被啟動（up.sh、應用啟動檢查都會拒絕）
#   3. 在現行資料寫入應用層維護鎖 tutor/MAINTENANCE（服務被意外啟動時會拒絕；換下後留在舊目錄）
#   4. docker compose stop student-api admin；有備份正在執行就中止
#   5. 用 docker compose ps／docker inspect 確認兩個容器都是 exited；狀態不明一律中止
#   6. 目錄 rename：DATA_ROOT → DATA_ROOT.before-<時間>，還原目錄 → DATA_ROOT
#   7. 在維護鎖上加 services=allowed（只允許啟動，入口仍回 503），啟動服務；只從容器內做健康檢查，
#      再在兩個容器內各做一次寫入探測（以各自的 UID，寫入可辨識的 ops_write_probe 表）
#   8. 全部通過才刪除維護鎖（入口在這一刻才恢復）；舊目錄保留到人工確認後再刪
# 任何一步失敗：不解除維護鎖（入口維持 503），第 7 步失敗時拿掉 services=allowed 並停止服務，
# 印出目前實際狀態、兩個目錄的位置與人工復原步驟，以非零結束。
#
# 環境變數（測試與 CI 用）：DATA_ROOT、LOCK_ROOT（預設讀 .env）、DOCKER（預設 docker）、DOCKER_COMPOSE（預設 "$DOCKER compose"）、
#   MV（預設 mv）、COMPOSE_PROJECT_NAME（預設 stat-tutor）、HEALTH_TRIES（預設 60）、HEALTH_SLEEP（預設 2 秒）
set -uo pipefail
cd "$(dirname "$0")" || exit 1
. ./ops-lock.sh

DOCKER=${DOCKER:-docker}
DC=${DOCKER_COMPOSE:-"$DOCKER compose"}
MV=${MV:-mv}
PROJECT=${COMPOSE_PROJECT_NAME:-stat-tutor}
HEALTH_TRIES=${HEALTH_TRIES:-60}
HEALTH_SLEEP=${HEALTH_SLEEP:-2}
DATA_ROOT=${DATA_ROOT:-$(envval DATA_ROOT)}
DATA_ROOT=${DATA_ROOT%/}
RESTORED=${1:-}
RESTORED=${RESTORED%/}
TS=$(date -u +%Y%m%dT%H%M%SZ)
LOCK="$MAINT"
BEFORE="$DATA_ROOT.before-$TS"
SERVICES="student-api admin"
PHASE=precheck
LOCK_MINE=0
ALLOW=0   # 1：驗證階段，維護鎖加上 services=allowed（服務可啟動，入口仍回 503）

say() { printf '%s\n' "$*"; }
write_lock() {
  printf 'phase=%s\nstarted_at=%s\ndata_root=%s\nrestored=%s\nbefore=%s\nupdated_at=%s\n' \
    "$PHASE" "$TS" "$DATA_ROOT" "$RESTORED" "$BEFORE" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$LOCK.tmp" &&
    { [ "$ALLOW" = 1 ] && echo 'services=allowed' >> "$LOCK.tmp"; true; } &&
    chmod 644 "$LOCK.tmp" && command mv -f "$LOCK.tmp" "$LOCK"
}
phase() { PHASE=$1; say "── $PHASE"; if [ "$LOCK_MINE" = 1 ]; then write_lock || say "（警告：無法更新 $LOCK）"; fi; }
what() {   # 一個目錄目前是什麼
  if [ ! -e "$1" ]; then echo "不存在"
  elif [ -f "$1/RESTORED.json" ]; then echo "存在（還原資料：$(sed -n 's/.*"snapshot": *"\([^"]*\)".*/\1/p' "$1/RESTORED.json" | head -1)）"
  else echo "存在"; fi
}
container_states() {
  for s in $SERVICES; do
    ids=$($DC ps -a -q "$s" 2>/dev/null) || { say "  $s：無法取得狀態"; continue; }
    [ -z "$ids" ] && { say "  $s：沒有容器"; continue; }
    for id in $ids; do say "  $s：$($DOCKER inspect -f '{{.State.Status}}' "$id" 2>/dev/null || echo 無法取得)"; done
  done
}
report() {
  say ""
  say "════ 目前狀態（停在：$PHASE）════"
  if [ -e "$LOCK" ]; then say "部署維護鎖：$LOCK（保留，未解除；入口回 503、服務無法啟動）"; else say "部署維護鎖：無"; fi
  say "DATA_ROOT     $DATA_ROOT：$(what "$DATA_ROOT")"
  say "舊資料目錄    $BEFORE：$(what "$BEFORE")"
  say "還原目錄      $RESTORED：$(what "$RESTORED")"
  [ -e "$DATA_ROOT/tutor/MAINTENANCE" ] && say "應用層維護鎖：$DATA_ROOT/tutor/MAINTENANCE（服務會拒絕啟動）"
  say "容器："; container_states
  say ""
  say "人工復原（詳見 deploy/README.md「還原切換失敗時的人工復原」）："
  case "$PHASE" in
    precheck)
      say "  沒有做任何變動。排除上述問題後重新執行。" ;;
    lock|app-lock|stop|verify-stopped)
      say "  資料目錄沒有換過。要放棄還原："
      say "    rm -f '$DATA_ROOT/tutor/MAINTENANCE' && rm -f '$LOCK' && ./up.sh"
      say "  要繼續：先確認兩個容器都已停止，再刪除 '$LOCK' 後重新執行本腳本。" ;;
    rename-old)
      say "  若 DATA_ROOT 仍存在，資料目錄沒有換過，處理方式同上。"
      say "  若 DATA_ROOT 不存在而舊資料目錄存在：mv '$BEFORE' '$DATA_ROOT'，再依上面放棄還原。" ;;
    rename-new)
      say "  舊資料已移到舊資料目錄，DATA_ROOT 目前不是可用的資料。先不要啟動服務。"
      say "  回到還原前：確認 DATA_ROOT 不存在（若被建立成空目錄，先移開檢查），然後"
      say "    mv '$BEFORE' '$DATA_ROOT' && rm -f '$DATA_ROOT/tutor/MAINTENANCE' && rm -f '$LOCK' && ./up.sh"
      say "  或完成切換：mv '$RESTORED' '$DATA_ROOT'，在 '$LOCK' 加一行 services=allowed，docker compose up -d student-api admin，"
      say "    從容器內做健康檢查與寫入探測（見 README），通過後 rm -f '$LOCK'。" ;;
    start|health|write-probe)
      say "  DATA_ROOT 已是還原資料，但啟動後的檢查沒有通過；服務已嘗試停止，入口一直維持 503。"
      say "  查看 docker compose logs student-api admin 找原因。"
      say "  回到還原前：docker compose stop student-api admin，確認都已 exited，然後"
      say "    mv '$DATA_ROOT' '$RESTORED' && mv '$BEFORE' '$DATA_ROOT' && rm -f '$DATA_ROOT/tutor/MAINTENANCE' && rm -f '$LOCK' && ./up.sh" ;;
  esac
}
fail() {
  say "失敗：$*"
  if [ "$ALLOW" = 1 ]; then   # 收回啟動許可，再停止服務；維護鎖保留，入口維持 503
    ALLOW=0; write_lock || say "（警告：無法更新 $LOCK）"
    $DC stop $SERVICES >/dev/null 2>&1 || say "（停止服務失敗）"
  fi
  report
  exit 1
}

# ── 1. 預檢（不做任何變動）──
phase precheck
[ -n "$RESTORED" ] || fail "用法：sudo ./restore-switch.sh <還原目錄>"
[ -n "$DATA_ROOT" ] || fail "DATA_ROOT 未設定（.env 或環境變數）"
[ -d "$DATA_ROOT" ] && [ ! -L "$DATA_ROOT" ] || fail "DATA_ROOT 不是目錄：$DATA_ROOT"
[ -d "$RESTORED" ] || fail "還原目錄不存在：$RESTORED"
[ -f "$RESTORED/RESTORED.json" ] || fail "$RESTORED 沒有 RESTORED.json：不是驗證完成的還原目錄"
for f in tutor/tutor.db research/research.db admin/admin.db; do [ -f "$RESTORED/$f" ] || fail "還原目錄缺少 $f"; done
DR=$(realpath "$DATA_ROOT") && RR=$(realpath "$RESTORED") || fail "無法解析路徑"
case "$RR/" in "$DR"/*) fail "還原目錄在 DATA_ROOT 裡面";; esac
case "$DR/" in "$RR"/*) fail "DATA_ROOT 在還原目錄裡面";; esac
dev_data=$(stat -c %d "$DATA_ROOT") && dev_rest=$(stat -c %d "$RESTORED") && dev_parent=$(stat -c %d "$(dirname "$DATA_ROOT")") || fail "無法取得檔案系統資訊"
[ "$dev_data" = "$dev_rest" ] && [ "$dev_data" = "$dev_parent" ] || fail "還原目錄與 DATA_ROOT 不在同一個檔案系統（rename 會變成複製）；請把 RESTORE_ROOT 放在同一個卷"
[ ! -e "$BEFORE" ] || fail "$BEFORE 已存在"
ops_acquire restore-switch || fail "無法取得部署操作互斥鎖"
[ ! -e "$LOCK" ] || fail "已有部署維護鎖 $LOCK：可能有另一個切換正在進行，或上次切換未完成（內容：$(tr '\n' ' ' < "$LOCK")）"

# ── 2. 部署維護鎖（noclobber：已存在就失敗）。執行中的服務從此刻起對外回 503 ──
( set -o noclobber; : > "$LOCK" ) 2>/dev/null || fail "無法建立維護鎖 $LOCK（可能剛被另一個程序建立）"
LOCK_MINE=1
phase lock

# ── 3. 應用層維護鎖寫入現行資料 ──
phase app-lock
[ -d "$DATA_ROOT/tutor" ] || fail "$DATA_ROOT/tutor 不存在"
printf '{"by":"restore-switch","started_at":"%s","restored":"%s"}\n' "$TS" "$RESTORED" > "$DATA_ROOT/tutor/MAINTENANCE" || fail "無法寫入 $DATA_ROOT/tutor/MAINTENANCE"

# ── 4. 停止服務 ──
phase stop
$DC stop $SERVICES || fail "docker compose stop 失敗"
running_jobs=$($DOCKER ps -q --filter "label=com.docker.compose.project=$PROJECT" --filter "label=com.docker.compose.service=backup") || fail "無法查詢備份容器狀態"
[ -z "$running_jobs" ] || fail "備份正在執行（$running_jobs），等它結束後再切換"

# ── 5. 以 Docker 狀態確認兩個容器都已 exited ──
phase verify-stopped
for s in $SERVICES; do
  ids=$($DC ps -a -q "$s") || fail "無法取得 $s 的容器狀態（狀態不明）"
  [ -n "$ids" ] || fail "找不到 $s 的容器（狀態不明）"
  for id in $ids; do
    st=$($DOCKER inspect -f '{{.State.Status}}' "$id") || fail "無法取得 $s（$id）的狀態（狀態不明）"
    [ "$st" = exited ] || fail "$s 的狀態是 '$st'，不是 exited"
  done
done

# ── 6. 目錄 rename（同一個檔案系統）──
MVT=""; "$MV" --help 2>&1 | grep -q -- '--no-target-directory' && MVT="-T"
phase rename-old
[ ! -e "$BEFORE" ] || fail "$BEFORE 已存在"
"$MV" $MVT -- "$DATA_ROOT" "$BEFORE" || fail "無法把 $DATA_ROOT 改名為 $BEFORE"
phase rename-new
[ ! -e "$DATA_ROOT" ] || fail "$DATA_ROOT 在改名後又出現了（可能有容器被啟動而建立了空目錄）"
"$MV" $MVT -- "$RESTORED" "$DATA_ROOT" || fail "無法把 $RESTORED 改名為 $DATA_ROOT"

# ── 7. 啟動（入口仍回 503）、容器內健康檢查、寫入探測 ──
ALLOW=1
phase start
$DC up -d $SERVICES || fail "docker compose up 失敗"
phase health
health() { $DC exec -T "$1" wget -qO- "$2" >/dev/null 2>&1; }
ok=0
for i in $(seq 1 "$HEALTH_TRIES"); do
  if health student-api http://127.0.0.1:8787/api/health && health admin http://127.0.0.1:8788/admin/api/health; then ok=1; break; fi
  sleep "$HEALTH_SLEEP"
done
[ "$ok" = 1 ] || fail "健康檢查逾時（$HEALTH_TRIES 次）"
phase write-probe
for s in $SERVICES; do
  $DC exec -T "$s" node --disable-warning=ExperimentalWarning scripts/write-probe.js || fail "$s 寫入探測失敗"
done

# ── 8. 完成 ──
PHASE=done
rm -f "$LOCK" || { say "警告：無法刪除 $LOCK（入口仍回 503）"; exit 1; }
say ""
say "切換完成：DATA_ROOT 現在是還原資料，入口已恢復。"
say "舊資料保留在 $BEFORE（內含 tutor/MAINTENANCE，不會被誤啟動）；人工確認無誤後再刪除。"
say "提醒：請重套撤回清單。"
