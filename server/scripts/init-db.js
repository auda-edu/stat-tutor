// 首次部署建立三個空資料庫（由 ./up.sh --init 在 backup 容器內以 ADMIN_UID:SHARED_GID 執行）。
// 服務本身在 REQUIRE_DATA=true 時不會自動建立資料庫：資料卷沒掛上或被換成空目錄時應該拒絕啟動，而不是開一個空庫。
// 三個都已存在：不做事。只有部分存在：拒絕（可能是資料卷掛錯）。都不存在：建立，權限 660。
import fs from 'node:fs';
import { openTutorDb } from '../src/db/tutor.js';
import { openResearchDb } from '../src/db/research.js';
import { openAdminDb } from '../src/db/admin.js';
import { assertNoDeployLock } from '../src/core/maintenance.js';

process.umask(0o007);
const files = { tutor: process.env.TUTOR_DB_PATH, research: process.env.RESEARCH_DB_PATH, admin: process.env.ADMIN_DB_PATH };
if (Object.values(files).some(f => !f)) { console.error('init-db：需要 TUTOR_DB_PATH、RESEARCH_DB_PATH、ADMIN_DB_PATH'); process.exit(2); }
try { assertNoDeployLock(); } catch (e) { console.error(`init-db：${e.message}`); process.exit(1); }
const have = Object.entries(files).filter(([, f]) => fs.existsSync(f)).map(([k]) => k);
if (have.length === 3) { console.log('init-db：三個資料庫都已存在，不做任何事'); process.exit(0); }
if (have.length) { console.error(`init-db：只有部分資料庫存在（${have.join('、')}），拒絕建立；請檢查資料卷`); process.exit(1); }
for (const [k, open] of [['tutor', openTutorDb], ['research', openResearchDb], ['admin', openAdminDb]]) {
  const db = open(files[k]);
  db.close();
  fs.chmodSync(files[k], 0o660);
}
console.log('init-db：已建立 tutor、research、admin 三個資料庫');
