# stat-tutor 研究版後端（第 1 階段原型）

規格：`stat-tutor-system-design.md` v0.2 §3–§7、§11–§13。這一階段只用合成名單跑通「p 值、預習模式」的端到端流程：
不碰真實學生資料、不接 NCU Portal、不做分派與解說式回饋、不做快取與批次。

試用版（根目錄 `index.html`、`config.js`、`concepts.js`、`worker/`）不受影響。

## 架構

```
學生瀏覽器 ──HTTPS（tailnet，https://stat-tutor.<tailnet>.ts.net）──▶ ts-student（tailscale serve）──▶ student-api（127.0.0.1:8787）
                                                                                       └─▶ tutor.db（SQLite WAL）
                                                                                       └─▶ 模型介面（FakeModel／AnthropicModel）
教師／研究助理 ──HTTPS（https://stat-tutor-admin.<tailnet>.ts.net）──▶ ts-admin ──▶ admin（127.0.0.1:8788）
                                                                       ├─▶ admin.db（教職員、session、解鎖、稽核）
                                                                       ├─▶ research.db（同意、代碼）
                                                                       └─▶ tutor.db（唯讀）
```

| 資料庫 | 內容 | 誰能寫 |
|---|---|---|
| tutor.db | 學生身分（只存 sub 的 HMAC）、學生 session、作答（sessions、turns、requests、attempts、api_calls、grades）、單實例租約 | student-api（admin 只讀） |
| admin.db | 教職員帳號、教職員 session、解鎖事件、管理與研究稽核 | admin |
| research.db | 同意狀態、研究代碼對照 | admin |

| 目錄 | 內容 |
|---|---|
| `src/core/` | 學生設定、作答狀態機（`engine.js`）、提示詞與輸出 schema、教材載入、遮蔽、模型介面、學生登入、單實例租約、營運日誌、備份 |
| `src/student/` | student-api（只開 tutor.db） |
| `src/admin/` | admin、教職員帳號（`staff.js`）與它自己的設定（含研究庫、管理庫路徑） |
| `src/db/` | tutor.db、admin.db、research.db 結構 |
| `public/`、`public-admin/` | 學生頁面、管理頁面（極簡） |
| `scripts/` | 合成名單、教職員帳號、備份、還原、端到端檢查 |
| `content.example/` | 範例教材（只有 p 值）。正式教材放 `CONTENT_DIR`，不進 git |

需要 Node 24 以上（使用內建 `node:sqlite`，不用編譯原生模組；映像固定 `node:24.15.0-alpine3.23`，內含 SQLite 3.51.3，啟動日誌會記錄實際版本）。

## 作答狀態（伺服器掌握）

學生端只送 `{ request_id, text, turn_version }` 到 `POST /api/sessions/:id/answer`。伺服器決定題目、輪數、遷移題、評分：

```
explain ──（模型 done=true 或已追問 3 次）──▶ transfer ──（評分成功）──▶ done
```

- **輪次版本 `turn_version`**：伺服器核發，每寫入一組有效回合就 +1。作答必須帶目前版本；舊分頁、重連或延遲送出的舊答案回 409 `version_conflict`，不會算進下一輪或遷移題。資料庫另有唯一索引保證每個版本只有一個學生回合。
- **伺服器端 attempt**：每次預留、接手、重試都產生新的 attempt（有效期限 = 模型逾時 + 寬限、預期輪次版本）。寫入交易內核對「attempt 仍是該 request 的目前 attempt、未過期、session 版本未變」，三者都成立才寫入；否則結果丟棄（`api_calls.status = discarded`）。失敗更新也在同一交易內核對。

每次作答：
1. **短交易**（`BEGIN IMMEDIATE`）：驗證 session 歸屬 → 已完成的 request_id 先重播 → 核對輪次版本與狀態 → 釋放過期 pending → 確認沒有其他 pending（另有部分唯一索引）→ 每日配額（按 attempt 計）→ 建立 attempt。
2. **交易外**呼叫模型，逾時（`MODEL_TIMEOUT_MS`）以 AbortController 中止；輸出用明確 schema 驗證（追問：`reply` 字串、`done` 布林；評分：`score` 為 0–3 整數、`label` 屬規準、`justification`、兩個陣列），不符就拒收並標 `invalid_output`。
3. **短交易**：核對 attempt 後寫入學生與助教回合、`api_calls`（token 與估算費用，按 attempt 記；用量未知時記 NULL 與 `usage_known = 0`，不記成 0）、版本 +1，存下回應以供重取。

| 情況 | 回應 |
|---|---|
| 同一 `request_id`、同內容重送（已完成） | 200，回傳當時的結果（`replayed: true`），不看版本、不再呼叫模型 |
| 同一 `request_id`、仍在處理 | 202 `pending` |
| 同一 `request_id`、內容不同 | 409 `request_id_reused` |
| 新作答帶舊的 `turn_version` | 409 `version_conflict`（附目前版本） |
| 同一 session 有別筆 pending | 409 `busy` |
| 模型失敗／逾時／輸出不合 schema | 502／504，不寫入回合；可用同一 `request_id`（新 attempt）或新的 id 重送 |
| attempt 過期後才回來 | 409 `attempt_expired` 或（已被接手）409 `superseded`，結果丟棄 |

**單實例**：原型只允許一個 student-api 實例（保證範圍是受控的單一容器）。啟動時在同一交易內取得 tutor.db 租約（`instance_lease`）並清理殘留 pending；另一個實例的心跳仍新鮮（預設 30 秒內）就拒絕啟動。每次預留與提交的交易都核對租約仍屬於本實例，被接手的舊實例回 503 `lease_lost`、結果丟棄。心跳遇到 SQLITE_BUSY 只記錄、下一拍再試，確定被接手才退出。正常停止（SIGTERM）釋放租約。admin 在 admin.db 也有自己的租約。租約只用來在啟動時防止雙實例，**不用來判斷能否還原**（還原切換以 Docker 的容器狀態為準，見下）。部署維護鎖（`MAINTENANCE_LOCK`，部署時是資料目錄之外的 `LOCK_ROOT/MAINTENANCE`，唯讀掛進容器）存在時：兩個服務拒絕啟動（內容有 `services=allowed` 的還原驗證階段例外）、**執行中的服務對健康檢查以外的請求一律回 503**、備份拒絕執行。tutor 資料夾的 `MAINTENANCE`（應用層，還原時留在被換下的舊資料）也會讓服務拒絕啟動。`REQUIRE_DATA=true`（compose 設定）時資料庫不存在就拒絕啟動，不自動建立空庫；首次部署由 `scripts/init-db.js` 建立。

學生端回應只有：題目、R 輸出（作業模式）、自己的作答、助教回覆、輪到時的遷移題、分數／等級／評語、規準等級名稱。
不含標準答案、核心要素、迷思代碼與說明、規準說明、模型與提示版本（`test/leak.test.js`）。

## 資料出口 × 角色 × 解鎖

| 出口 | teacher 解鎖前／後 | ra 解鎖前／後 |
|---|---|---|
| `GET /admin/api/progress` 全班完成數 | ✓／✓ | ✓／✓ |
| `GET /admin/api/unlock` 是否解鎖 | ✓／✓ | ✓／✓ |
| `POST /admin/api/unlock`（記錄操作者、證據、時間；與稽核同一交易） | ✗／✗ | ✓／✓ |
| `GET`／`POST /admin/api/consent` | ✗／✗ | ✓／✓ |
| `POST /admin/api/codes`、`GET /admin/api/codes/summary`（只有筆數，無匯出） | ✗／✗ | ✓／✓ |
| `GET /admin/api/export`（代碼化逐字稿與評分，只含已同意者；另需 `RESEARCH_ENABLED=true`） | ✗／✓ | ✗／✓ |
| `GET /admin/api/audit` | ✗／✗ | ✓／✓ |
| 學生 API | 學生只看自己的 session；教職員 cookie 無效 | |

所有格子在 `test/roles.test.js` 測試。解鎖、匯出、匯入、登入、帳號變更都寫 admin.db 的 `audit_log`。
**解鎖依研究助理人工確認，系統無法核實成績系統**（管理頁面與 API 回應都有標示）。教職員改密碼或停權時撤銷該帳號所有 session（`scripts/create-staff.js`、`--disable`）。

## 外送與日誌

- 模型請求本體只有 `model`、`max_tokens`、`system`（規則＋教材）、`messages`（題目與遮蔽後作答）；不帶 metadata、學生識別、IP。
- 遮蔽（`src/core/redact.js`）：9 位數學號樣式（含全形數字）、email。入庫的作答也是遮蔽後版本。
- 營運日誌（stdout JSON）只有白名單欄位：時間、路由樣板（例如 `/api/sessions/:id/answer`，不記實際路徑）、狀態碼、耗時、token 數。不印帳密與設定。
- 登入 body 上限 2 KB、學生 API body 16 KB、管理 API 1 MB。消耗一次性密碼與建立 session 在同一交易。
- 真 API 金鑰只從 `ANTHROPIC_API_KEY` 讀；`MODEL_PROVIDER=fake` 時不打真 API。

## 本機開發

```sh
cd server
npm ci
npm test                                     # 全部測試（node:test），含啟動兩個服務程序的端到端

export DATA_DIR=./data CONTENT_DIR=./content.example HASH_PEPPER=dev-pepper-0123456789 MODEL_PROVIDER=fake RESEARCH_ENABLED=true COOKIE_SECURE=false
npm run start:student &                      # http://127.0.0.1:8787/（先啟動，建立 tutor.db）
npm run roster -- --out roster-out           # 45 個假學生（FAKE001…FAKE045）與一次性密碼
STAFF_PASSWORD=pw-teacher1-0123456789 npm run staff -- teacher1 teacher
STAFF_PASSWORD=pw-ra1-0123456789 npm run staff -- ra1 ra
npm run start:admin &                        # http://127.0.0.1:8788/
E2E_TEACHER=teacher1:pw-teacher1-0123456789 E2E_RA=ra1:pw-ra1-0123456789 node scripts/e2e-check.js --roster roster-out
DATA_CLASSIFICATION=synthetic npm run backup -- --out backups
```

## 備份與還原

- 快照：先對 tutor、research、admin 三庫各取寫入鎖（其他寫入者暫停等待），全部鎖到後才 online backup，所以三庫是同一時間點；manifest 記錄持鎖時間 `lock_held_ms`，必須恰好一組完整檔案。拿不到鎖（SQLITE_BUSY 超過等待時間）就放棄並放掉已拿到的鎖。
- 加密：`BACKUP_PASSPHRASE` 有設就 AES-256-GCM。`DATA_CLASSIFICATION` 不是 `synthetic`（未設定視為正式資料）時缺金鑰就拒絕；明文備份的 manifest 標「未加密：僅限合成資料」。
- 還原分兩段：
  - `scripts/restore.js`（`restoreToDir`）只把快照還原到一個**新的、隔離的目錄**並驗證：manifest 完整、校驗碼、integrity_check、必要資料表、結構版本、mode／GID（明確設定，不依賴 umask），全部通過才寫 `RESTORED.json`；失敗就刪掉本次新建的目錄。永遠不碰使用中的資料目錄（輸出目錄與資料目錄重疊時拒絕；compose 的 `restore` 服務也不掛資料卷），服務不需要停。
  - 切換由部署層的 `deploy/restore-switch.sh` 執行（與 `up.sh`、排程備份共用互斥鎖）：部署維護鎖（入口開始回 503）→ 停止服務 → 以 `docker compose ps`／`docker inspect` 確認兩個容器都是 exited（狀態不明一律中止）→ 整個資料目錄 rename → 啟動（入口仍 503）、容器內健康檢查、兩個容器內各做一次寫入探測（`scripts/write-probe.js`，寫入可辨識的 `ops_write_probe` 表）→ 全部通過才解除維護鎖、入口恢復。任何一步失敗都保留維護鎖並印出實際狀態與人工復原步驟。細節見 `deploy/README.md`。
- 結構版本：三個資料庫都有 `PRAGMA user_version`；舊版原型的資料庫不能沿用，啟動時明確報錯。

## 第 1 階段還沒做的

- NCU Portal 登入（`AuthProvider` 介面已抽象；`sub` 與學號的對應待計中確認）。
- 分派（Williams 設計）、解說式回饋、作業模式（R 程式）、無 AI 任務串接 —— 第 2 階段。
- 撤回流程（在途批次取消、還原後重套撤回清單的自動化）—— 第 2 階段。
- 提示快取、批次評分、教師圖表 —— 第 3 階段。
- research.db 由獨立的研究服務帳號持有（目前 admin 容器同時掛管理庫與研究庫）、research.db 靜態加密、異地備份、金鑰保管人。
- 登入嘗試次數限制；遮蔽姓名、檔名、路徑等（R 程式作業時擴充）。
- 多實例部署（目前以租約強制單實例）。
