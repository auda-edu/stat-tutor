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
# 備份：三庫同時上寫入鎖取一致快照（輸出含持鎖時間 lock_held_ms），gzip；
# DATA_CLASSIFICATION=real 時必須有 BACKUP_PASSPHRASE，否則拒絕；保留 30 天
sudo docker compose --profile tools run --rm backup
# 排程：NAS 的 cron 每天 03:00 執行上面這行

# 還原：student-api 與 admin 都要停止（只停一個會被拒絕）
sudo docker compose stop student-api admin
sudo docker compose --profile tools run --rm backup node scripts/restore.js /backups/snapshot-<時間> --force
sudo docker compose up -d
```

還原的步驟：
1. 在 `data/tutor/MAINTENANCE` 建立維護鎖。鎖存在時，student-api 與 admin 都拒絕啟動（取得租約前後各檢查一次）。
2. 讀兩個資料庫的租約，確認 student-api 與 admin 都已停止。**狀態讀不到或讀取出錯，一律停止操作。**
3. 解密、解壓到各資料夾內的新目錄 `restore-staging-<時間>/`，做 integrity_check、必要資料表、結構版本檢查；權限明確設為 0660、群組為 `SHARED_GID`（不依賴 umask）。
4. 切換前再確認一次兩個服務都停止。
5. 依序（research → admin → tutor）切換：原檔（主檔、`-wal`、`-shm`）逐一搬到 `pre-restore-<時間>/`，再把新檔放上。每一步都記在維護鎖的 `journal` 裡。
6. 任何一步失敗就依 journal 反向復原：只把本次放上的新檔移回暫存目錄、只把已移出的原檔搬回，**不刪除任何沒動過的原檔（包括 WAL）**。確實復原後才回報「已恢復原狀」並解除維護鎖。
7. 成功後解除維護鎖；原檔保留在 `pre-restore-<時間>/`，確認無誤後可以手動刪除。

還原後須重套撤回清單（撤回流程在第 2 階段實作）。

### 還原中斷時的人工復原

如果 `restore.js` 回報「復原未完成」，或程序在切換途中被中止（例如斷電、`docker kill`），`data/tutor/MAINTENANCE` 會留著，兩個服務都無法啟動。這時：

1. **不要啟動服務**，也不要刪掉 MAINTENANCE。先備份目前三個資料夾的完整狀態（`cp -a`）。
2. 讀 `data/tutor/MAINTENANCE`（JSON）：`status` 是目前階段，`journal` 依序列出每一步：
   - `{"op":"moved","from":原位置,"to":pre-restore 內的位置}`：原檔已搬開
   - `{"op":"placed","path":正式位置,"staged":暫存位置}`：新檔已放上
   - 有 `"undone": true` 的步驟表示自動復原已經做完那一步
3. 要回到還原前：依 journal **反向**處理沒有 `undone` 的步驟——`placed` 把正式位置的檔案移回 `staged`；`moved` 把 `to` 移回 `from`。同一個資料庫的主檔、`-wal`、`-shm` 必須一起回到原位，不能只搬主檔。
4. 要改成完成還原：確認三個資料庫的正式位置都是新檔，且舊的 `-wal`、`-shm` 都不在正式位置旁邊（舊 WAL 配新主檔會損壞資料）。
5. 確認後刪除 `restore-staging-*`（若已不需要）與 MAINTENANCE，再 `docker compose up -d`。

限制：journal 在每次搬移**之後**才寫入，程序若剛好在搬移與寫 journal 之間被中止，最後一步可能沒有記錄。請比對各資料夾的實際內容（正式位置、`pre-restore-*`、`restore-staging-*`）。`-shm` 只是共享記憶體索引，可以刪除重建；`-wal` 不可刪除，裡面可能有尚未寫回主檔的交易。

## 單實例

student-api 與 admin 各只能跑一個實例（tutor.db、admin.db 內的租約）。取得租約與啟動清理在同一交易；student-api 在每次預留與提交時核對租約仍屬於自己，被接手的舊實例無法寫入。保證範圍是**受控的單一容器**：不要 `docker compose up --scale student-api=2`。容器當掉後，最多等租約過期（`LEASE_MS`，預設 30 秒）才會重新啟動成功，Docker 會自動重試。心跳遇到寫入競爭只記錄 `heartbeat_busy`，不會退出。

## 舊資料卷

7e3537d 版原型建立的資料庫（`tutor.db` 內含教職員與解鎖表、沒有結構版本）不能沿用。服務啟動時會檢查 `PRAGMA user_version`，不符就報錯並拒絕啟動（日誌 `"error":"schema"`）。請改用新的空資料夾作為 `DATA_ROOT`；舊資料只有合成資料，可直接封存或刪除。

## NAS 首次部署驗收清單

逐項做完並記錄結果與時間（照 Codex 第二輪複審列的項目）。

| # | 項目 | 怎麼驗 | 結果 |
|---|---|---|---|
| 1 | 兩個 sidecar 加入 tailnet、取得憑證 | `docker compose logs ts-student ts-admin`；tailnet 管理頁看到兩台；`docker compose exec ts-student tailscale serve status` | |
| 2 | Serve 有開、Funnel 沒開 | `tailscale serve status` 只列 tailnet 內 HTTPS；`tailscale funnel status` 為空；從公網連兩個主機名都失敗 | |
| 3 | 可達性 | 學生裝置：只能開 `stat-tutor`；教職員裝置：兩個都能開；**非 tailnet 裝置**：兩個都打不開 | |
| 4 | cookie 只屬於自己的主機 | 瀏覽器開發者工具：`stat-tutor` 只有 `__Host-st_session`，`stat-tutor-admin` 只有 `__Host-st_admin`；兩者都有 Secure、HttpOnly、SameSite=Lax，沒有 Domain | |
| 5 | 登出失效 | 登出後用舊 cookie 重送 `/api/me`、`/admin/api/me` 都是 401；改密碼或停權後舊 session 失效 | |
| 6 | 解鎖前後匯出矩陣 | 教師、研究助理各試 progress／consent／codes／export／audit／unlock，對照 `server/README.md` 的出口表；解鎖前 export 403、解鎖後 200 | |
| 7 | 檔案 owner／GID／mode | `ls -ln data/*`：tutor 資料夾 10001:10000 2770、檔案 660；research、admin、backups 10002 700 | |
| 8 | 主機沒有公開埠 | `docker compose ps` 沒有 Ports；`ss -ltnp` 沒有 8787／8788；從 NAS 公網 IP 掃不到 | |
| 9 | 一次排程備份 | cron 跑一次，記錄 `lock_held_ms`、耗時、檔案大小；manifest 的 encrypted／data_class 正確 | |
| 10 | 停機三庫還原 | 停 student-api 與 admin → restore → 只停一個時會被拒絕；記錄耗時 | |
| 11 | 還原後兩種 UID 新寫入 | 還原後啟動：新學生登入並完成一輪作答（student UID 寫 tutor.db）；教職員登入、研究助理匯入一筆同意（admin UID 寫 admin.db、research.db）；`scripts/e2e-check.js --post-restore` | |
| 12 | 耗時與 NAS 負載 | 記錄部署、備份、還原耗時；`docker stats` 的記憶體（合計 ≤ 1 GB）與 CPU；NAS 既有服務是否受影響 | |

## 更新

```sh
git fetch && git checkout <新 commit>
cd deploy && sudo docker compose build && sudo docker compose up -d
```
