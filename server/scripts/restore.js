// 用法：node scripts/restore.js <snapshot 目錄> [--force]
// 先停止 student-api 與 admin。還原到 TUTOR_DB_PATH、RESEARCH_DB_PATH；順序 research → tutor。
import { loadAdminConfig } from '../src/admin/config.js';
import { restore } from '../src/core/backup.js';

const dir = process.argv[2];
if (!dir) { console.error('用法：node scripts/restore.js <snapshot 目錄> [--force]'); process.exit(2); }
const cfg = loadAdminConfig();
const r = restore(dir, { tutor: cfg.tutorDbPath, research: cfg.researchDbPath },
  { passphrase: process.env.BACKUP_PASSPHRASE || '', force: process.argv.includes('--force') });
console.log(JSON.stringify({ restored: r.restored, created_at: r.manifest.created_at }));
console.log('提醒：還原後請重套撤回清單，再啟動服務。');
