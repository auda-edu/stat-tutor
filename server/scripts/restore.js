// 用法：node scripts/restore.js <snapshot 目錄> [--out <新目錄>]
// 只把快照還原到一個新的、隔離的目錄並驗證（manifest、校驗碼、integrity_check、必要資料表、結構版本、mode／GID），
// 永遠不碰正在使用的資料目錄；服務不需要停止。輸出目錄的結構與 DATA_ROOT 相同（tutor/、research/、admin/）。
// 預設輸出到 $RESTORE_ROOT/restored-<時間>（容器內 RESTORE_ROOT=/restore）。
// RESTORE_GID：還原檔與資料夾的群組（部署時為 SHARED_GID）。
// 切換到新資料目錄由部署層執行：deploy/restore-switch.sh <還原目錄>。
import path from 'node:path';
import { restoreToDir } from '../src/core/backup.js';

const args = process.argv.slice(2);
const oi = args.indexOf('--out');
const out = oi >= 0 ? args[oi + 1] : null;
const dir = args.find((a, i) => !a.startsWith('--') && (oi < 0 || i !== oi + 1));
if (!dir || (oi >= 0 && !out)) { console.error('用法：node scripts/restore.js <snapshot 目錄> [--out <新目錄>]'); process.exit(2); }
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const outDir = out || path.join(process.env.RESTORE_ROOT || 'restore', `restored-${stamp}`);
// 使用中的資料目錄：各資料庫的資料夾與其上一層（即 DATA_ROOT）。有設定才比對；compose 的 restore 服務根本不掛資料卷
const live = ['TUTOR_DB_PATH', 'RESEARCH_DB_PATH', 'ADMIN_DB_PATH'].filter(k => process.env[k])
  .flatMap(k => [path.dirname(process.env[k]), path.dirname(path.dirname(process.env[k]))]);
if (process.env.DATA_DIR) live.push(process.env.DATA_DIR);
const gid = process.env.RESTORE_GID ? parseInt(process.env.RESTORE_GID, 10) : null;
const t0 = Date.now();
try {
  const r = restoreToDir(dir, outDir, { passphrase: process.env.BACKUP_PASSPHRASE || '', gid, liveDirs: live });
  console.log(JSON.stringify({ restored_to: r.dir, name: path.basename(r.dir), snapshot: r.info.snapshot, created_at: r.info.created_at,
    data_class: r.info.data_class, ms: Date.now() - t0 }));
  console.log(`已還原並驗證到 ${path.basename(r.dir)}（使用中的資料沒有變動）。切換：sudo ./restore-switch.sh <RESTORE_ROOT>/${path.basename(r.dir)}`);
  console.log('提醒：切換後請重套撤回清單。');
} catch (e) {
  console.error(`還原失敗：${e.message}`);
  console.error('使用中的資料沒有變動；本次建立的輸出目錄已刪除。');
  process.exit(1);
}
