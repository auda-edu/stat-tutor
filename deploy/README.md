# NAS 部署（第 1 階段：合成資料、只在 tailnet 內提供）

對象：ACL NAS（ASUSTOR AS6508T，Docker CE）。`docker` 需要 sudo，由授權維運者執行。

## 入口設計

| 主機名（MagicDNS） | 由誰提供 | 後端 |
|---|---|---|
| `https://stat-tutor.<tailnet>.ts.net` | `ts-student`（Tailscale sidecar，`tailscale serve`） | student-api `127.0.0.1:8787` |
| `https://stat-tutor-admin.<tailnet>.ts.net` | `ts-admin`（Tailscale sidecar） | admin `127.0.0.1:8788` |

為什麼這樣做：
- **HTTPS**：瀏覽器在 HTTP（非 localhost）下沒有 `crypto.randomUUID()` 等安全上下文 API；tailscale serve 用 tailnet 的憑證提供 HTTPS，不用自己管憑證。前端另有不依賴安全上下文的 request_id 後備產生方式。
- **兩個不同主機名**：cookie 不分埠，同一 IP 的兩個埠會共用 cookie。現在兩個服務各有自己的主機名，cookie 用 `__Host-` 前綴（瀏覽器強制 Secure、Path=/、不得設 Domain，所以只屬於那個主機名），彼此互不相通。
- **主機不開任何埠**：應用程式只綁在 sidecar 網路命名空間內的 127.0.0.1，只有 tailscale serve 連得到。
- **網路隔離**：學生端（ts-student + student-api）在 `student_net`，管理端在 `admin_net`；學生容器連不到 admin。sidecar 用 userspace 模式，應用容器的流量不會進 tailnet。
- 替代方案（NAS 上一個 Caddy 用兩個主機名做反向代理）也可行，但要自己處理憑證與 DNS，而且兩個服務會在同一個代理網路上；sidecar 方案更單純，之後要換校方正式入口時，只要替換 sidecar。

## 服務、身分與卷

| 服務 | 執行身分 | 卷 | 記憶體 |
|---|---|---|---|
| ts-student | （tailscale 映像） | `TS_STATE_ROOT/student` | 128 MB |
| student-api | `STUDENT_UID:SHARED_GID`（10001:10000） | `data/tutor`（讀寫）、`content`（唯讀） | 384 MB |
| ts-admin | （tailscale 映像） | `TS_STATE_ROOT/admin` | 128 MB |
| admin | `ADMIN_UID:SHARED_GID`（10002:10000） | `data/tutor`（程式唯讀開啟）、`data/research`、`data/admin` | 256 MB |
| backup（需要時 `run`） | `ADMIN_UID:SHARED_GID` | 上面三個資料夾、`backups` | 128 MB |

合計 1 GB。student-api **不掛** `data/research`、`data/admin`（CI 在容器內檢查）。不掛 Docker socket；應用容器根目錄唯讀、`cap_drop: ALL`、`no-new-privileges`。映像基底固定版本與 digest。

## 第一次部署

準備條件（老師）：
1. tailnet 管理頁開啟 **MagicDNS** 與 **HTTPS Certificates**。
2. 產生兩把 **auth key**（建議 tagged、一次性、預先核准），之後填進 `.env`。不要放進 git。
3. Tailscale ACL：`stat-tutor-admin` 只開給教師與研究助理的裝置；`stat-tutor` 開給測試學生的裝置。

```sh
# 1. 取得程式碼
cd /volume1/stat-tutor && git clone https://github.com/auda-edu/stat-tutor.git app
cd app && git checkout <要部署的 commit>

# 2. 資料夾與權限
sudo mkdir -p /volume1/stat-tutor/{data/tutor,data/research,data/admin,content,backups,tailscale/student,tailscale/admin}
sudo chown 10001:10000 /volume1/stat-tutor/data/tutor && sudo chmod 2770 /volume1/stat-tutor/data/tutor
sudo chown 10002:10000 /volume1/stat-tutor/data/research /volume1/stat-tutor/data/admin /volume1/stat-tutor/backups
sudo chmod 700 /volume1/stat-tutor/data/research /volume1/stat-tutor/data/admin /volume1/stat-tutor/backups
sudo chmod 700 /volume1/stat-tutor/tailscale

# 3. 教材（不進 git）
sudo cp server/content.example/concepts.js /volume1/stat-tutor/content/

# 4. 設定
cp deploy/.env.example deploy/.env && chmod 600 deploy/.env
#    填 HASH_PEPPER（openssl rand -base64 32）、TS_AUTHKEY_STUDENT、TS_AUTHKEY_ADMIN

# 5. 檢查設定、建映像、啟動
cd deploy
sudo docker compose config -q
sudo docker compose build
sudo docker compose up -d
sudo docker compose logs --tail 20 student-api admin   # 啟動日誌含 sqlite_version（應為 3.51.3 以上）
sudo docker compose logs ts-student ts-admin            # 確認兩個節點已加入 tailnet
```

第一次登入成功後，節點狀態存在 `TS_STATE_ROOT`，可以把 `.env` 裡的 auth key 清掉。

## 建帳號與合成名單

```sh
cd /volume1/stat-tutor/app/deploy
# 教職員：密碼從檔案讀，不出現在終端或日誌
sudo install -m 600 /dev/null /tmp/pw && sudo sh -c 'openssl rand -base64 18 > /tmp/pw'
sudo docker compose run --rm -v /tmp/pw:/run/pw:ro -e STAFF_PASSWORD_FILE=/run/pw admin \
  node scripts/create-staff.js teacher1 teacher
# （研究助理同上，角色 ra；把 /tmp/pw 交給本人後刪除）
# 停權並撤銷 session：
sudo docker compose run --rm admin node scripts/create-staff.js --disable teacher1

# 45 個假學生（一次性密碼輸出到資料卷內，交給測試者後刪除）
sudo install -d -o 10001 -g 10000 -m 2770 /volume1/stat-tutor/roster-out
sudo docker compose run --rm -v /volume1/stat-tutor/roster-out:/out student-api \
  node scripts/gen-roster.js --out /out
```

研究助理登入 `https://stat-tutor-admin.<tailnet>.ts.net/` 後，用 `roster-out/codes.json`、`consent.json` 匯入代碼對照與同意狀態。

## 端到端檢查（假模型）

從 tailnet 內任一台有 Node 24 的電腦：

```sh
cd server
E2E_TEACHER=teacher1:<密碼> E2E_RA=ra1:<密碼> node scripts/e2e-check.js --roster <roster-out 的副本> \
  --student https://stat-tutor.<tailnet>.ts.net --admin https://stat-tutor-admin.<tailnet>.ts.net
```

匯出那一步需要 `RESEARCH_ENABLED=true`（合成資料測試時才打開）。

## 備份與還原

```sh
# 備份（三庫同批一致快照，gzip；DATA_CLASSIFICATION=real 時必須有 BACKUP_PASSPHRASE，否則拒絕；保留 30 天）
sudo docker compose --profile tools run --rm backup
# 排程：NAS 的 cron 每天 03:00 執行上面這行

# 還原：先停服務（student-api 租約仍有效時還原會拒絕）；失敗時原資料維持原狀，服務請保持停止
sudo docker compose stop student-api admin
sudo docker compose --profile tools run --rm backup node scripts/restore.js /backups/snapshot-<時間> --force
sudo docker compose start student-api admin
```

還原後須重套撤回清單（撤回流程在第 2 階段實作）。

## 單實例

student-api 只能跑一個實例（tutor.db 內的租約）。不要 `docker compose up --scale student-api=2`。容器當掉後，最多等租約過期（`LEASE_MS`，預設 30 秒）才會重新啟動成功，Docker 會自動重試。

## 只有在 NAS 實際入口才能驗證的項目

- 兩個 sidecar 實際加入 tailnet、取得 HTTPS 憑證、`tailscale serve` 正確轉發。
- 瀏覽器透過 `https://…ts.net` 登入時，`__Host-` cookie 被接受，而且兩個主機名的 cookie 互不相通。
- Tailscale ACL 確實只讓教職員裝置連到 admin 主機名。
- 學生容器能連出到 Anthropic API（接真模型時）。
- NAS 的 UID／GID 與資料夾權限、cron 備份排程、對既有服務的負載。

## 更新

```sh
git fetch && git checkout <新 commit>
cd deploy && sudo docker compose build && sudo docker compose up -d
```
