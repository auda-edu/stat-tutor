// 用法：node scripts/restore.js <snapshot 目錄> [--force]
// 先停止 student-api 與 admin（兩者的租約都必須已失效；狀態讀不到就停止操作）。
// 還原到 TUTOR_DB_PATH、RESEARCH_DB_PATH、ADMIN_DB_PATH；還原期間 tutor 資料夾有 MAINTENANCE 鎖，兩個服務都無法啟動。
// RESTORE_GID：還原檔的群組（部署時為 SHARED_GID）；檔案權限固定 0660。
import { loadAdminConfig } from '../src/admin/config.js';
import { restore, RestoreRollbackError } from '../src/core/backup.js';

const dir = process.argv[2];
if (!dir) { console.error('用法：node scripts/restore.js <snapshot 目錄> [--force]'); process.exit(2); }
const cfg = loadAdminConfig();
const gid = process.env.RESTORE_GID ? parseInt(process.env.RESTORE_GID, 10) : null;
const t0 = Date.now();
try {
  const r = restore(dir, { tutor: cfg.tutorDbPath, research: cfg.researchDbPath, admin: cfg.adminDbPath },
    { passphrase: process.env.BACKUP_PASSPHRASE || '', force: process.argv.includes('--force'), leaseMs: cfg.leaseMs, gid });
  console.log(JSON.stringify({ restored: r.restored, created_at: r.manifest.created_at, data_class: r.manifest.data_class, ms: Date.now() - t0, kept: r.kept }));
  console.log('提醒：還原後請重套撤回清單，再啟動服務。');
} catch (e) {
  console.error(e.message);
  if (e instanceof RestoreRollbackError) console.error('維護鎖已保留：請依 deploy/README.md「還原中斷時的人工復原」處理後再啟動服務。');
  else console.error('服務請維持停止；原資料庫未變動。');
  process.exit(1);
}
