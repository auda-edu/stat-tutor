# NAS 部署（第 1 階段：合成資料、只開 Tailscale）

對象：ACL NAS（ASUSTOR AS6508T，Docker CE、Tailscale 100.84.145.108）。`docker` 需要 sudo，由授權維運者執行。

## 服務

| 服務 | 埠（只綁 Tailscale IP） | 讀寫的資料 | 記憶體上限 |
|---|---|---|---|
| student-api | 8787 | `data/tutor/`（tutor.db）、`content/`（唯讀） | 512 MB |
| admin | 8788 | `data/tutor/`、`data/research/`（research.db） | 384 MB |
| backup（需要時 `run`） | — | 上面兩個資料夾、`backups/` | 128 MB |

- student-api **不掛** `data/research/`，程式碼也不會開啟 research.db（`server/test/isolation.test.js` 檢查）。
- 不掛 Docker socket；容器根目錄唯讀、`cap_drop: ALL`、`no-new-privileges`。
- 兩個服務都只在 Tailscale 介面上開埠；admin 另有應用層帳號與角色（teacher／ra）。Tailscale ACL 請限制只有教師與研究助理的裝置能連 8788。

## 第一次部署

```sh
# 1. 取得程式碼（NAS 上）
cd /volume1/stat-tutor && git clone https://github.com/auda-edu/stat-tutor.git app
cd app && git checkout <要部署的 commit>

# 2. 建資料夾與權限（APP_UID/APP_GID 與 .env 一致）
sudo mkdir -p /volume1/stat-tutor/{data/tutor,data/research,content,backups}
sudo chown -R 1000:1000 /volume1/stat-tutor/data /volume1/stat-tutor/backups
sudo chmod 700 /volume1/stat-tutor/data/research /volume1/stat-tutor/backups

# 3. 教材：把正式教材（或範例）放進 content/，不進 git
cp server/content.example/concepts.js /volume1/stat-tutor/content/

# 4. 設定
cp deploy/.env.example deploy/.env && chmod 600 deploy/.env
#    填 HASH_PEPPER（openssl rand -base64 32）、TAILSCALE_IP 等

# 5. 建映像並啟動
cd deploy
sudo docker compose build
sudo docker compose up -d
sudo docker compose logs --tail 20      # 啟動日誌會印出 sqlite_version（應為 3.51.3 以上）
```

## 建帳號與合成名單

```sh
cd /volume1/stat-tutor/app/deploy
# 教師與研究助理（密碼不給 STAFF_PASSWORD 時會隨機產生並印出一次）
sudo docker compose run --rm admin node scripts/create-staff.js teacher1 teacher
sudo docker compose run --rm admin node scripts/create-staff.js ra1 ra
# 45 個假學生（一次性密碼輸出到資料卷內，交給測試者後刪除）
sudo docker compose run --rm -v /volume1/stat-tutor/roster-out:/out student-api \
  node scripts/gen-roster.js --out /out
```

研究助理登入 `http://<Tailscale IP>:8788/` 後，用 `roster-out/codes.json`、`consent.json` 匯入代碼對照與同意狀態。

## 端到端檢查（假模型）

```sh
cd /volume1/stat-tutor/app/server
E2E_TEACHER=teacher1:<密碼> E2E_RA=ra1:<密碼> node scripts/e2e-demo.js \
  --roster /volume1/stat-tutor/roster-out --student http://100.84.145.108:8787 --admin http://100.84.145.108:8788
```

（NAS 上沒有 Node 時，可從 Tailscale 內任一台有 Node 24 的電腦執行。）

## 備份與還原

```sh
# 備份（兩庫同批快照，gzip；BACKUP_PASSPHRASE 有設就 AES-256-GCM 加密；保留 30 天）
sudo docker compose --profile tools run --rm backup
# 排程：NAS 的 cron 每天 03:00 執行上面這行

# 還原（先停服務；順序 research → tutor；目標存在時需 --force，舊檔改名保留）
sudo docker compose stop student-api admin
sudo docker compose --profile tools run --rm backup node scripts/restore.js /backups/snapshot-<時間> --force
sudo docker compose start student-api admin
```

還原後須重套撤回清單（撤回流程在第 2 階段實作）。

## 更新

```sh
git fetch && git checkout <新 commit>
cd deploy && sudo docker compose build && sudo docker compose up -d
```
