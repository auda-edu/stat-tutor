// 用法：node scripts/backup.js [--out /backup/dir] [--keep-days 30]
// 讀 TUTOR_DB_PATH、RESEARCH_DB_PATH、ADMIN_DB_PATH（或 DATA_DIR）。
// BACKUP_PASSPHRASE 有設就加密；DATA_CLASSIFICATION 不是 synthetic 時（預設視為正式資料）缺金鑰就拒絕執行。
// 輸出含持鎖時間 lock_held_ms（其他寫入者在這段時間會等待）。
import path from 'node:path';
import { loadAdminConfig } from '../src/admin/config.js';
import { snapshot, BackupPolicyError } from '../src/core/backup.js';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const cfg = loadAdminConfig();
const out = path.resolve(arg('--out', process.env.BACKUP_DIR || 'backups'));
const t0 = Date.now();
try {
  const r = await snapshot({ tutor: cfg.tutorDbPath, research: cfg.researchDbPath, admin: cfg.adminDbPath }, out, {
    passphrase: process.env.BACKUP_PASSPHRASE || '', keepDays: parseInt(arg('--keep-days', '30'), 10),
    dataClass: process.env.DATA_CLASSIFICATION || 'real' });
  console.log(JSON.stringify({ snapshot: path.basename(r.dir), encrypted: r.manifest.encrypted, note: r.manifest.note,
    lock_held_ms: r.manifest.lock_held_ms, ms: Date.now() - t0, files: r.manifest.files.map(f => [f.db, f.bytes]), pruned: r.pruned.length }));
} catch (e) {
  console.error(e instanceof BackupPolicyError ? e.message : `備份失敗：${e.message}`);
  process.exit(1);
}
