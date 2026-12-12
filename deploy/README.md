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
| restore（需要時 `run`） | `ADMIN_UID:SHARED_GID` | `backups`（唯讀）、`restore`；**不掛任何資料卷** | 128 MB（不與 backup 同時） |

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
sudo mkdir -p /volume1/stat-tutor/{data/tutor,data/research,data/admin,content,backups,restore,tailscale/student,tailscale/admin}
sudo chown 10001:10000 /volume1/stat-tutor/data/tutor && sudo chmod 2770 /volume1/stat-tutor/data/tutor
sudo chown 10002:10000 /volume1/stat-tutor/data/research /volume1/stat-tutor/data/admin /volume1/stat-tutor/backups /volume1/stat-tutor/restore
sudo chmod 700 /volume1/stat-tutor/data/research /volume1/stat-tutor/data/admin /volume1/stat-tutor/backups /volume1/stat-tutor/restore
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
sudo ./backup-cron.sh
# 排程：NAS 的 cron 每天 03:00 執行（還原切換進行中或未完成時會略過）
#   0 3 * * * cd /volume1/stat-tutor/app/deploy && ./backup-cron.sh >> /volume1/stat-tutor/backup.log 2>&1
```

還原分成兩段，第一段完全不碰使用中的資料，第二段才換目錄。

### 第一段：還原到新目錄並驗證（服務照常執行）

```sh
sudo docker compose --profile tools run --rm restore /backups/snapshot-<時間>
# 輸出：{"restored_to":"/restore/restored-<時間>","name":"restored-<時間>",...}
```

- `restore` 服務只掛 `backups`（唯讀）與 `RESTORE_ROOT`（預設 `/volume1/stat-tutor/restore`），**沒有任何資料卷**，碰不到使用中的資料。程式本身也會拒絕與資料目錄重疊的輸出位置，且輸出目錄必須是新的。
- 做的事：manifest 完整、校驗碼、解密、integrity_check、必要資料表、結構版本；目錄結構與 `DATA_ROOT` 相同（`tutor/`、`research/`、`admin/`），權限明確設定（不依賴 umask）：
  - 還原目錄本身 750、`tutor/` 2770、`research/`、`admin/` 700，群組都是 `SHARED_GID`
  - 三個資料庫檔 660、群組 `SHARED_GID`
- 全部通過才寫 `RESTORED.json`（切換腳本只接受有這個檔的目錄）。任何一步失敗就刪掉本次新建的目錄。
- `RESTORE_ROOT` 必須與 `DATA_ROOT` 在**同一個檔案系統**（切換用目錄 rename；切換腳本會檢查）。

### 第二段：切換（`restore-switch.sh`）

```sh
cd deploy
sudo ./restore-switch.sh /volume1/stat-tutor/restore/restored-<時間>
```

以 **Docker 的容器狀態**判斷服務是否停止，不看應用層租約。步驟：

1. 預檢（不做任何變動）：還原目錄有 `RESTORED.json` 與三個資料庫、與 `DATA_ROOT` 在同一個檔案系統、沒有未完成的切換。
2. 建立部署層維護鎖 `<DATA_ROOT>.MAINTENANCE`（例如 `/volume1/stat-tutor/data.MAINTENANCE`，放在資料目錄旁邊，換目錄後仍在）。內容記錄目前階段 `phase=`。存在期間排程備份會略過、再次執行切換會被拒絕。
3. 在現行資料寫入應用層維護鎖 `data/tutor/MAINTENANCE`：服務若被意外啟動會拒絕啟動，備份也會拒絕。換下後這個鎖留在舊目錄，舊資料不會被誤用。
4. `docker compose stop student-api admin`；有備份容器正在執行就中止。
5. 用 `docker compose ps -a -q` 與 `docker inspect` 確認兩個容器都是 `exited`。查不到、找不到容器、或任何其他狀態，一律中止。
6. 目錄 rename：`data` → `data.before-<時間>`，`restored-<時間>` → `data`。
7. `docker compose up -d student-api admin`，在容器內做健康檢查，再在兩個容器內各跑一次寫入探測（`scripts/write-probe.js`，以各自的 UID 對 tutor.db／research.db、admin.db 寫入一筆不改變資料的交易）。
8. 全部通過才刪除 `<DATA_ROOT>.MAINTENANCE`。舊目錄 `data.before-<時間>` 保留，人工確認無誤後再刪。

任何一步失敗：**不解除維護鎖**，以非零結束，並印出停在哪一步、`DATA_ROOT`／舊目錄／還原目錄各自目前是什麼、兩個容器的狀態，以及對應的人工復原指令。第 7 步失敗時會先嘗試停止服務。

還原後須重套撤回清單（撤回流程在第 2 階段實作）。

### 還原切換失敗時的人工復原

`restore-switch.sh` 失敗時印出的「目前狀態」就是依據；也可以自己看 `<DATA_ROOT>.MAINTENANCE` 的 `phase=`，以及三個目錄是否存在（還原資料的目錄裡有 `RESTORED.json`）。原則：

- **先不要啟動服務**，也不要刪任何目錄。兩份資料（舊目錄與還原目錄）都是完整的，只是位置不同；切換從頭到尾只做目錄 rename，不刪除、不覆寫任何資料庫檔。
- 停在 `precheck`：沒有任何變動。
- 停在 `lock`、`app-lock`、`stop`、`verify-stopped`、或 `rename-old` 且 `DATA_ROOT` 仍存在：資料目錄沒有換過。要放棄：刪除 `data/tutor/MAINTENANCE` 與 `<DATA_ROOT>.MAINTENANCE`，`docker compose up -d`。要重試：確認兩個容器都已停止，刪除 `<DATA_ROOT>.MAINTENANCE`（`data/tutor/MAINTENANCE` 留著無妨）後重新執行。
- 停在 `rename-new`（`DATA_ROOT` 不存在，舊資料在 `data.before-<時間>`）：
  - 回到還原前：`mv data.before-<時間> data`，再刪 `data/tutor/MAINTENANCE` 與 `<DATA_ROOT>.MAINTENANCE`，`docker compose up -d`。
  - 或完成切換：`mv restore/restored-<時間> data`，`docker compose up -d`，自己做健康檢查與一次新寫入，再刪 `<DATA_ROOT>.MAINTENANCE`。
  - 若 `DATA_ROOT` 被建立成空目錄（有人在這期間啟動了容器，Docker 會自動建立掛載點），先 `docker compose stop`、確認那是空目錄後移開，再做上面的動作。
- 停在 `start`、`health`、`write-probe`（`DATA_ROOT` 已是還原資料）：用 `docker compose logs student-api admin` 找原因。要回到還原前：`docker compose stop student-api admin`，確認都是 exited，`mv data restore/restored-<時間>`、`mv data.before-<時間> data`，刪 `data/tutor/MAINTENANCE`，`docker compose up -d`，確認舊資料正常後再刪 `<DATA_ROOT>.MAINTENANCE`。

限制：

- 兩次 rename 不是單一原子操作。中間被中止（斷電、`kill`）時會停在 `rename-new` 的狀態，`DATA_ROOT` 暫時不存在，依上面處理。
- 第 7 步啟動後服務就對 tailnet 開放。若健康檢查通過、寫入探測才失敗，這段期間使用者的寫入只存在還原資料那一份；回到還原前就看不到這些寫入。
- 部署層維護鎖只有本腳本與 `backup-cron.sh` 會看。手動執行 `docker compose up` 不會被它擋住；應用層的 `data/tutor/MAINTENANCE` 才會讓服務拒絕啟動。

## 單實例

student-api 與 admin 各只能跑一個實例（tutor.db、admin.db 內的租約）。租約只用來在啟動時防止雙實例，**不用來判斷能否還原**：還原切換以 Docker 的容器狀態為準（見上）。取得租約與啟動清理在同一交易；student-api 在每次預留與提交時核對租約仍屬於自己，被接手的舊實例無法寫入。保證範圍是**受控的單一容器**：不要 `docker compose up --scale student-api=2`。容器當掉後，最多等租約過期（`LEASE_MS`，預設 30 秒）才會重新啟動成功，Docker 會自動重試。心跳遇到寫入競爭只記錄 `heartbeat_busy`，不會退出。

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
| 7 | 檔案 owner／GID／mode | `ls -ln data/*`：tutor 資料夾 10001:10000 2770、檔案 660；research、admin、backups、restore 10002 700。還原切換後：`data` 750、tutor 2770、research／admin 700，群組 10000，資料庫檔 660 | |
| 8 | 主機沒有公開埠 | `docker compose ps` 沒有 Ports；`ss -ltnp` 沒有 8787／8788；從 NAS 公網 IP 掃不到 | |
| 9 | 一次排程備份 | `backup-cron.sh` 由 cron 跑一次，記錄 `lock_held_ms`、耗時、檔案大小；manifest 的 encrypted／data_class 正確 | |
| 10 | 三庫還原與切換 | `run --rm restore` 還原到新目錄（服務照常、`data` 不變）→ `restore-switch.sh` 切換；記錄兩段各自的耗時與停機時間 | |
| 11 | 還原後兩種 UID 新寫入 | 切換腳本的寫入探測通過；另外手動：新學生登入並完成一輪作答（student UID 寫 tutor.db）；教職員登入、研究助理匯入一筆同意（admin UID 寫 admin.db、research.db）；`scripts/e2e-check.js --post-restore` | |
| 12 | 耗時與 NAS 負載 | 記錄部署、備份、還原耗時；`docker stats` 的記憶體（合計 ≤ 1 GB）與 CPU；NAS 既有服務是否受影響 | |

## 更新

```sh
git fetch && git checkout <新 commit>
cd deploy && sudo docker compose build && sudo docker compose up -d
```
