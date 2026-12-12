// 寫入探測：由 deploy/restore-switch.sh 在切換驗證階段於服務容器內執行（以該服務的 UID），確認能實際寫入它負責的資料庫。
// 探測資料寫在獨立的 ops_write_probe 表（業務程式與匯出都不讀它），每筆標記 kind='restore-switch-write-probe'，
// 一眼可辨識為探測資料；不碰任何業務資料表。
// student：tutor.db；admin：research.db、admin.db。
import { DatabaseSync } from 'node:sqlite';

export const PROBE_TABLE = 'ops_write_probe';
export const PROBE_KIND = 'restore-switch-write-probe';

const svc = process.env.STAT_TUTOR_SERVICE;
const files = svc === 'student' ? [process.env.TUTOR_DB_PATH] : svc === 'admin' ? [process.env.RESEARCH_DB_PATH, process.env.ADMIN_DB_PATH] : [];
if (!files.length || files.some(f => !f)) { console.error('write-probe：STAT_TUTOR_SERVICE 或資料庫路徑未設定'); process.exit(2); }
const results = [];
try {
  for (const f of files) {
    const db = new DatabaseSync(f);
    try {
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('BEGIN IMMEDIATE');
      db.exec(`CREATE TABLE IF NOT EXISTS ${PROBE_TABLE} (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, service TEXT NOT NULL, uid INTEGER, at TEXT NOT NULL)`);
      const r = db.prepare(`INSERT INTO ${PROBE_TABLE} (kind, service, uid, at) VALUES (?, ?, ?, ?)`)
        .run(PROBE_KIND, svc, process.getuid?.() ?? null, new Date().toISOString());
      db.exec('COMMIT');
      results.push({ db: f, probe_id: Number(r.lastInsertRowid) });
    } finally { db.close(); }
  }
  console.log(JSON.stringify({ write_probe: 'ok', uid: process.getuid?.(), files: results }));
} catch (e) {
  console.error(`write-probe 失敗：${e.message}`);
  process.exit(1);
}
