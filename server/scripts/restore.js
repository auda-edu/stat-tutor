// 用法：node scripts/restore.js <snapshot 目錄> [--force]
// 先停止 student-api 與 admin。還原到 TUTOR_DB_PATH、RESEARCH_DB_PATH、ADMIN_DB_PATH。
// 失敗時所有目標維持原狀；服務請保持停止，排除問題後再啟動。
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { loadAdminConfig } from '../src/admin/config.js';
import { restore } from '../src/core/backup.js';

const dir = process.argv[2];
if (!dir) { console.error('用法：node scripts/restore.js <snapshot 目錄> [--force]'); process.exit(2); }
const cfg = loadAdminConfig();
const leaseMs = parseInt(process.env.LEASE_MS || '30000', 10);
const isServiceRunning = () => {
  if (!fs.existsSync(cfg.tutorDbPath)) return false;
  const db = new DatabaseSync(cfg.tutorDbPath, { readOnly: true });
  try {
    const r = db.prepare("SELECT heartbeat_at FROM instance_lease WHERE name = 'student-api'").get();
    return !!r && Date.now() - r.heartbeat_at < leaseMs;
  } catch { return false; } finally { db.close(); }
};
try {
  const r = restore(dir, { tutor: cfg.tutorDbPath, research: cfg.researchDbPath, admin: cfg.adminDbPath },
    { passphrase: process.env.BACKUP_PASSPHRASE || '', force: process.argv.includes('--force'), isServiceRunning });
  console.log(JSON.stringify({ restored: r.restored, created_at: r.manifest.created_at, data_class: r.manifest.data_class }));
  console.log('提醒：還原後請重套撤回清單，再啟動服務。');
} catch (e) {
  console.error(e.message);
  console.error('服務請維持停止；原資料庫未變動。');
  process.exit(1);
}
