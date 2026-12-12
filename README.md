# stat-tutor：生物統計概念對話助教

「生物統計與 R 應用」課程（國立中央大學生醫系）教學實踐研究計畫使用的 AI 對話助教。
學生先用自己的話解釋一個統計概念，AI 以蘇格拉底式提問追問最多三輪（不直接給答案），
接著回答一題遷移題，最後依 0–3 規準評分（迷思／部分正確／正確／能遷移）。

- 試用網址：https://auda-edu.github.io/stat-tutor/
- 概念內容（標準答案、核心要素、常見迷思、題目、R 輸出、遷移題）：`concepts.js`
- 後端：`worker/`（Cloudflare Worker）。提示詞在後端組成，API 金鑰只存在 Worker 的 secret。

## 架構

```
瀏覽器（GitHub Pages：index.html + concepts.js + config.js）
   │  POST /api/tutor、/api/grade、/api/log（試用碼、概念、模式、對話紀錄）
   ▼
Cloudflare Worker（檢查來源網域、試用碼、每日次數；組提示詞）
   │
   ▼
Anthropic Messages API
```

## 部署步驟

1. GitHub Pages：Settings → Pages → Source 選 `Deploy from a branch`，分支 `main`、資料夾 `/ (root)`。
2. Cloudflare Worker（需要免費 Cloudflare 帳號與 Node.js）：
   ```bash
   cd worker
   npx wrangler login
   npx wrangler kv namespace create RL      # 把 id 填進 wrangler.toml
   npx wrangler kv namespace create LOGS    # 把 id 填進 wrangler.toml
   npx wrangler secret put ANTHROPIC_API_KEY
   npx wrangler secret put ACCESS_CODES     # 審查者試用碼，可用逗號分隔多組
   npx wrangler deploy
   ```
3. 把 Worker 網址（例如 `https://stat-tutor.xxxx.workers.dev`）填進 `config.js` 的 `API_BASE`，推上 `main`。
4. 審查者連結可直接帶入試用碼：`https://auda-edu.github.io/stat-tutor/?code=試用碼`

## 研究版（開發中）

- `server/`：研究版後端第 1 階段原型（student-api、admin、SQLite），說明見 `server/README.md`；NAS 部署見 `deploy/README.md`。

## 研究版待辦

- 學生端改用校內登入（NCU Portal），紀錄依學號寫入資料庫，與審查者紀錄分開。
- 教師端檢視與匯出全班紀錄。
- 依課程進度增加概念（迴歸係數、檢定力等）。
