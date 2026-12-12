// 用法：node scripts/backup.js [--out /backup/dir] [--keep-days 30]
// 讀 TUTOR_DB_PATH、RESEARCH_DB_PATH（或 DATA_DIR）；BACKUP_PASSPHRASE 有設就加密。
import path from 'node:path';
import { loadAdminConfig } from '../src/admin/config.js';
import { snapshot } from '../src/core/backup.js';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const cfg = loadAdminConfig();
const out = path.resolve(arg('--out', process.env.BACKUP_DIR || 'backups'));
const r = await snapshot({ tutor: cfg.tutorDbPath, research: cfg.researchDbPath }, out,
  { passphrase: process.env.BACKUP_PASSPHRASE || '', keepDays: parseInt(arg('--keep-days', '30'), 10) });
console.log(JSON.stringify({ snapshot: r.dir, encrypted: r.manifest.encrypted, files: r.manifest.files.map(f => [f.db, f.bytes]), pruned: r.pruned }));
