# stat-tutor 研究版後端（第 1 階段原型）

規格：`stat-tutor-system-design.md` v0.2 §3–§7、§11–§13。這一階段只用合成名單跑通「p 值、預習模式」的端到端流程：
不碰真實學生資料、不接 NCU Portal、不做分派與解說式回饋、不做快取與批次。

試用版（根目錄 `index.html`、`config.js`、`concepts.js`、`worker/`）不受影響。

## 架構

```
學生瀏覽器 ──▶ student-api（Hono，:8787）──▶ tutor.db（SQLite WAL）
                     │
                     └──▶ 模型介面（FakeModel／AnthropicModel，只送教材、題目、遮蔽後作答）
教師／研究助理 ──Tailscale──▶ admin（Hono，:8788）──▶ tutor.db + research.db
```

| 目錄 | 內容 |
|---|---|
| `src/core/` | 設定、作答狀態機（`engine.js`）、提示詞、教材載入、遮蔽、模型介面、登入抽象層、營運日誌、備份 |
| `src/student/` | student-api（只開 tutor.db） |
| `src/admin/` | admin（角色、解鎖、同意、代碼、匯出）與它自己的設定（含 research.db 路徑） |
| `src/db/` | tutor.db、research.db 結構 |
| `public/`、`public-admin/` | 學生頁面、管理頁面（極簡） |
| `scripts/` | 合成名單、建教職員帳號、備份、還原、端到端示範 |
| `content.example/` | 範例教材（只有 p 值）。正式教材放 `CONTENT_DIR`，不進 git |

需要 Node 24 以上（使用內建 `node:sqlite`，不用編譯原生模組；Node 24.15 內含 SQLite 3.51.3）。

## 作答狀態（伺服器掌握）

學生端只送 `{ request_id, text }` 到 `POST /api/sessions/:id/answer`。伺服器決定題目、輪數、遷移題、評分：

```
explain ──（模型 done=true 或已追問 3 次）──▶ transfer ──（評分成功）──▶ done
```

每次作答：
1. **短交易**（`BEGIN IMMEDIATE`）：驗證 session 歸屬與狀態 → 冪等檢查 → 釋放過期 pending → 確認沒有其他 pending（另有部分唯一索引保證）→ 每日配額 → 預留 request。
2. **交易外**呼叫模型，逾時（`MODEL_TIMEOUT_MS`）以 AbortController 中止。
3. **短交易**：確認 request 仍是 pending（沒被接手）→ 寫入學生與助教回合、`api_calls`（token、估算費用）、更新狀態 → 把回應存進 request 以供重取。

| 情況 | 回應 |
|---|---|
| 同一 `request_id`、同內容重送（已完成） | 200，回傳當時的結果（`replayed: true`），不再呼叫模型 |
| 同一 `request_id`、仍在處理 | 202 `pending` |
| 同一 `request_id`、內容不同 | 409 `request_id_reused` |
| 同一 session 有別筆 pending | 409 `busy` |
| 模型失敗／逾時 | 502／504，不寫入回合；可用同一或新的 `request_id` 重送 |
| pending 過期後被新請求接手，舊請求才回來 | 舊請求 409 `superseded`，結果丟棄（`api_calls.status = discarded`） |
| 服務重啟 | 啟動時把殘留 pending 標成 `expired`（單一實例前提） |

學生端回應只有：題目、R 輸出（作業模式）、自己的作答、助教回覆、輪到時的遷移題、分數／等級／評語、規準等級名稱。
不含標準答案、核心要素、迷思代碼與說明、規準說明、模型與提示版本（`test/leak.test.js`）。

## 資料出口 × 角色 × 解鎖

| 出口 | teacher 解鎖前／後 | ra 解鎖前／後 |
|---|---|---|
| `GET /admin/api/progress` 全班完成數 | ✓／✓ | ✓／✓ |
| `GET /admin/api/unlock` 是否解鎖 | ✓／✓ | ✓／✓ |
| `POST /admin/api/unlock`（記錄操作者、證據、時間） | ✗／✗ | ✓／✓ |
| `GET`／`POST /admin/api/consent` | ✗／✗ | ✓／✓ |
| `POST /admin/api/codes`、`GET /admin/api/codes/summary`（只有筆數，無匯出） | ✗／✗ | ✓／✓ |
| `GET /admin/api/export`（代碼化逐字稿與評分，只含已同意者；另需 `RESEARCH_ENABLED=true`） | ✗／✓ | ✗／✓ |
| `GET /admin/api/audit` | ✗／✗ | ✓／✓ |
| 學生 API | 學生只看自己的 session；教職員 cookie 無效 | |

所有格子在 `test/roles.test.js` 測試。解鎖、匯出、匯入、登入都寫 `audit_log`。

## 外送與日誌

- 模型請求本體只有 `model`、`max_tokens`、`system`（規則＋教材）、`messages`（題目與遮蔽後作答）；不帶 metadata、學生識別、IP。
- 遮蔽（`src/core/redact.js`）：9 位數學號樣式（含全形數字）、email。入庫的作答也是遮蔽後版本。
- 營運日誌（stdout JSON）只有白名單欄位：時間、路由（id 換成 `:id`）、狀態碼、耗時、token 數。
- 真 API 金鑰只從 `ANTHROPIC_API_KEY` 讀；`MODEL_PROVIDER=fake` 時不打真 API。

## 本機開發

```sh
cd server
npm ci
npm test                                     # 全部測試（node:test）

export DATA_DIR=./data CONTENT_DIR=./content.example HASH_PEPPER=dev-pepper-0123456789 MODEL_PROVIDER=fake RESEARCH_ENABLED=true
npm run roster -- --out roster-out           # 45 個假學生（FAKE001…FAKE045）與一次性密碼
STAFF_PASSWORD=t-pass-123 npm run staff -- teacher1 teacher
STAFF_PASSWORD=ra-pass-123 npm run staff -- ra1 ra
npm run start:student &                      # http://127.0.0.1:8787/
npm run start:admin &                        # http://127.0.0.1:8788/
node scripts/e2e-demo.js --roster roster-out # 端到端示範
BACKUP_PASSPHRASE=demo npm run backup -- --out backups
```

主要環境變數見 `deploy/.env.example`。NAS 部署見 `deploy/README.md`。

## 第 1 階段還沒做的

- NCU Portal 登入（`AuthProvider` 介面已抽象；`sub` 與學號的對應待計中確認）。
- 分派（Williams 設計）、解說式回饋、作業模式（R 程式）、無 AI 任務串接 —— 第 2 階段。
- 撤回流程（在途批次取消、還原後重套撤回清單的自動化）—— 第 2 階段。
- 提示快取、批次評分、教師圖表 —— 第 3 階段。
- OS／服務帳號層級的 research.db 隔離（目前是容器卷隔離＋應用層；admin 容器同時掛兩庫）、research.db 靜態加密、異地備份。
- 登入嘗試次數限制；遮蔽姓名、檔名、路徑等（R 程式作業時擴充）。
