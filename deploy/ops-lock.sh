# 部署操作共用的鎖（由 up.sh、backup-cron.sh、restore-switch.sh 以 `. ./ops-lock.sh` 載入）。
#
# 兩把鎖都放在資料目錄之外的 LOCK_ROOT（預設 /volume1/stat-tutor/lock，root 擁有、755）：
#   $LOCK_ROOT/ops.lock.d   互斥鎖（mkdir 原子建立）：同一時間只允許一個啟動／更新、備份或還原切換。
#                           持有者結束就釋放；持有程序已不存在時視為殘留，自動清除。
#   $LOCK_ROOT/MAINTENANCE  部署維護鎖：還原切換進行中或未完成。存在時 up.sh、排程備份、另一次切換都拒絕；
#                           這個資料夾以唯讀掛進 student-api 與 admin（/lock），服務啟動時也檢查，
#                           存在時健康檢查以外的請求一律 503。
envval() { sed -n "s/^$1=//p" .env 2>/dev/null | tail -1; }
LOCK_ROOT=${LOCK_ROOT:-$(envval LOCK_ROOT)}
LOCK_ROOT=${LOCK_ROOT:-/volume1/stat-tutor/lock}
LOCK_ROOT=${LOCK_ROOT%/}
MAINT="$LOCK_ROOT/MAINTENANCE"
OPS="$LOCK_ROOT/ops.lock.d"
OPS_MINE=0

ops_release() { if [ "$OPS_MINE" = 1 ]; then rm -rf "$OPS"; OPS_MINE=0; fi; }
# ops_acquire <操作名稱>：取得互斥鎖，失敗回傳非零（不等待）
ops_acquire() {
  mkdir -p "$LOCK_ROOT" || { echo "無法建立 $LOCK_ROOT"; return 1; }
  if ! mkdir "$OPS" 2>/dev/null; then
    holder=$(cat "$OPS/owner" 2>/dev/null || true)
    pid=$(printf '%s\n' "$holder" | sed -n 's/^pid=//p')
    if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then
      echo "清除殘留的操作鎖（持有程序 $pid 已不存在）：$holder" | tr '\n' ' '; echo
      rm -rf "$OPS"
      mkdir "$OPS" 2>/dev/null || { echo "另一個部署操作正在進行"; return 1; }
    else
      echo "另一個部署操作正在進行（$OPS）：$(printf '%s' "$holder" | tr '\n' ' ')"
      return 1
    fi
  fi
  OPS_MINE=1
  printf 'pid=%s\nop=%s\nat=%s\n' "$$" "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$OPS/owner"
  trap ops_release EXIT
}
