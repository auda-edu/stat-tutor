// 備份與還原：SQLite online backup 產生 tutor.db、research.db 的同批快照，gzip 壓縮，可選 AES-256-GCM 加密。
// 還原順序：先 research.db，再 tutor.db（研究端的撤回／同意狀態先就位，避免還原後短暫用到舊的同意資料）。
// 還原後必須重套撤回清單（第 2 階段實作撤回時補上自動化）。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';

const MAGIC = Buffer.from('STB1');
export const RESTORE_ORDER = ['research', 'tutor'];

function encrypt(buf, passphrase) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), ct]);
}
function decrypt(buf, passphrase) {
  if (!buf.subarray(0, 4).equals(MAGIC)) throw new Error('不是加密備份');
  const salt = buf.subarray(4, 20), iv = buf.subarray(20, 32), tag = buf.subarray(32, 48);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(buf.subarray(48)), d.final()]);
}
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

// dbs: { tutor: '/path/tutor.db', research: '/path/research.db' }
export async function snapshot(dbs, outRoot, { passphrase = '', keepDays = 30 } = {}) {
  const dir = path.join(outRoot, `snapshot-${stamp()}`);
  fs.mkdirSync(dir, { recursive: true });
  const files = [];
  let sqlite_version = null;
  for (const name of Object.keys(dbs)) {
    const src = new DatabaseSync(dbs[name]);
    src.exec('PRAGMA busy_timeout = 5000');
    sqlite_version = src.prepare('select sqlite_version() v').get().v;
    const tmp = path.join(dir, `${name}.db.tmp`);
    const t = new Date().toISOString();
    await backup(src, tmp);
    src.close();
    let buf = zlib.gzipSync(fs.readFileSync(tmp), { level: 9 });
    fs.rmSync(tmp);
    if (passphrase) buf = encrypt(buf, passphrase);
    const file = `${name}.db.gz${passphrase ? '.enc' : ''}`;
    fs.writeFileSync(path.join(dir, file), buf, { mode: 0o600 });
    files.push({ db: name, file, sha256: sha(buf), bytes: buf.length, taken_at: t });
  }
  const manifest = { format: 1, created_at: new Date().toISOString(), sqlite_version, encrypted: !!passphrase, restore_order: RESTORE_ORDER, files };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const pruned = prune(outRoot, keepDays);
  return { dir, manifest, pruned };
}

export function prune(outRoot, keepDays) {
  if (!keepDays || keepDays <= 0) return [];
  const cutoff = Date.now() - keepDays * 86400_000;
  const gone = [];
  for (const d of fs.readdirSync(outRoot)) {
    if (!d.startsWith('snapshot-')) continue;
    const p = path.join(outRoot, d);
    if (fs.statSync(p).mtimeMs < cutoff) { fs.rmSync(p, { recursive: true, force: true }); gone.push(d); }
  }
  return gone;
}

// targets: { tutor: '/path/tutor.db', research: '/path/research.db' }；服務必須先停止
export function restore(snapshotDir, targets, { passphrase = '', force = false } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(snapshotDir, 'manifest.json'), 'utf8'));
  if (manifest.encrypted && !passphrase) throw new Error('這份備份有加密，需要 BACKUP_PASSPHRASE');
  // 先全部驗證，再動任何檔案
  const ready = {};
  for (const f of manifest.files) {
    if (!targets[f.db]) continue;
    const buf = fs.readFileSync(path.join(snapshotDir, f.file));
    if (sha(buf) !== f.sha256) throw new Error(`${f.file} 校驗碼不符`);
    const raw = zlib.gunzipSync(manifest.encrypted ? decrypt(buf, passphrase) : buf);
    const tmp = targets[f.db] + '.restore-tmp';
    fs.mkdirSync(path.dirname(tmp), { recursive: true });
    fs.writeFileSync(tmp, raw, { mode: 0o600 });
    const chk = new DatabaseSync(tmp);
    const ok = chk.prepare('PRAGMA integrity_check').get();
    chk.close();
    if (Object.values(ok)[0] !== 'ok') { fs.rmSync(tmp); throw new Error(`${f.db} integrity_check 失敗`); }
    ready[f.db] = tmp;
  }
  const done = [];
  for (const name of manifest.restore_order || RESTORE_ORDER) {
    if (!ready[name]) continue;
    const target = targets[name];
    if (fs.existsSync(target)) {
      if (!force) throw new Error(`${target} 已存在；確認服務已停止後加 --force`);
      fs.renameSync(target, `${target}.pre-restore-${stamp()}`);
    }
    for (const ext of ['-wal', '-shm']) fs.rmSync(target + ext, { force: true });
    fs.renameSync(ready[name], target);
    done.push(name);
  }
  return { restored: done, manifest };
}
