# 部署操作共用的鎖（由 up.sh、backup-cron.sh、restore-switch.sh 以 `. ./ops-lock.sh` 載入）。
#
# 兩把鎖都放在資料目錄之外的 LOCK_ROOT（預設 /volume1/stat-tutor/lock，root 擁有、755）：
#   $LOCK_ROOT/ops.lock.d   互斥鎖：以 mkdir 原子建立，同一時間只允許一個啟動／更新、備份或還原切換。
#                           目錄已存在就一律拒絕（不自動清除殘留鎖），印出持有者資訊與人工處理步驟。
#                           取得時寫入隨機 token；釋放時只有 token 相符才刪除，不相符就不動並警告。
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
OPS_TOKEN=""

ops_token() {
  { head -c 16 /dev/urandom 2>/dev/null | od -An -tx1 | tr -d ' \n'; } || true
  printf '%s%s%s' "$$" "$RANDOM" "$(date +%s%N 2>/dev/null)"
}

# 只刪除自己持有的鎖：owner 檔的 token 與本程序取得時的 token 相符才刪除
ops_release() {
  [ "$OPS_MINE" = 1 ] || return 0
  OPS_MINE=0
  cur=$(sed -n 's/^token=//p' "$OPS/owner" 2>/dev/null)
  if [ -n "$OPS_TOKEN" ] && [ "$cur" = "$OPS_TOKEN" ]; then
    rm -rf "$OPS"
  else
    echo "警告：$OPS 的 token 與本程序不符（已被他人持有或被人工移除），不刪除" >&2
  fi
}

# ops_acquire <操作名稱>：取得互斥鎖；已有鎖（含殘留鎖）就拒絕並回傳非零，不等待、不接管
ops_acquire() {
  mkdir -p "$LOCK_ROOT" || { echo "無法建立 $LOCK_ROOT"; return 1; }
  if ! mkdir "$OPS" 2>/dev/null; then
    echo "另一個部署操作正在進行，或有殘留的操作鎖：$OPS"
    if [ -f "$OPS/owner" ]; then sed -n 's/^\(op\|pid\|at\)=/  \1=/p' "$OPS/owner"; else echo "  （沒有持有者資訊：可能剛被建立）"; fi
    echo "  若確定沒有任何部署操作在執行（見 deploy/README.md「手動移除殘留的操作鎖」），才可手動 rm -rf '$OPS'"
    return 1
  fi
  OPS_TOKEN=$(ops_token)
  OPS_MINE=1
  trap ops_release EXIT
  printf 'token=%s\npid=%s\nop=%s\nat=%s\n' "$OPS_TOKEN" "$$" "$1" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$OPS/owner.tmp" &&
    mv -f "$OPS/owner.tmp" "$OPS/owner"
}
