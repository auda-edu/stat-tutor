// 寫入探測：由 deploy/restore-switch.sh 在切換後於服務容器內執行（以該服務的 UID），確認能實際寫入它負責的資料庫。
// 寫法：BEGIN IMMEDIATE，把 user_version 設回原值再 COMMIT（真的寫一個 WAL frame，但不改變任何資料或結構）。
// student：tutor.db；admin：research.db、admin.db。
import { DatabaseSync } from 'node:sqlite';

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
      const v = db.prepare('PRAGMA user_version').get().user_version;
      db.exec(`PRAGMA user_version = ${Number(v)}`);
      db.exec('COMMIT');
      results.push({ db: f, user_version: v });
    } finally { db.close(); }
  }
  console.log(JSON.stringify({ write_probe: 'ok', uid: process.getuid?.(), files: results }));
} catch (e) {
  console.error(`write-probe 失敗：${e.message}`);
  process.exit(1);
}
