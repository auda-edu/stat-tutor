// 備份與還原。
//
// 快照：先對每個資料庫各開一條連線並 BEGIN IMMEDIATE（取得寫入鎖，其他寫入者暫停等待），
// 全部鎖到之後才逐一 online backup，最後一起放鎖。所以所有庫的快照對應同一個時間點。
// 寫入者被擋的時間約等於備份耗時（小型資料庫為毫秒級）；它們的 busy_timeout 是 5 秒。
//
// manifest 必須恰好包含一組完整檔案（EXPECTED_DBS 每個一次，不多不少）。
//
// 還原：預檢全部目標 → 全部解密／解壓到暫存檔並 integrity_check → 依序切換（研究 → 管理 → 學生），
// 每個目標的原檔（含 -wal、-shm）先改名保留；任何一步失敗就把已切換的全部換回原狀。
// 服務必須維持停止（student-api 租約仍新鮮時拒絕還原）。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';

const MAGIC = Buffer.from('STB1');
export const EXPECTED_DBS = ['tutor', 'research', 'admin'];
export const RESTORE_ORDER = ['research', 'admin', 'tutor'];
export const REQUIRED_TABLES = { tutor: ['sessions', 'turns'], research: ['consent', 'codes'], admin: ['staff', 'unlock_events', 'audit_log'] };
export const SYNTHETIC_ONLY_NOTE = '未加密：僅限合成資料';

export class BackupPolicyError extends Error {}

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
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace(/\.(\d+)Z$/, '.$1Z');

// 正式資料（dataClass = 'real'，預設）沒有加密金鑰就拒絕
export function checkPolicy({ passphrase, dataClass }) {
  if (!passphrase && dataClass !== 'synthetic') {
    throw new BackupPolicyError('正式設定（DATA_CLASSIFICATION 不是 synthetic）必須設定 BACKUP_PASSPHRASE，拒絕產生明文備份');
  }
}

// dbs: { tutor, research, admin }（路徑）
export async function snapshot(dbs, outRoot, { passphrase = '', keepDays = 30, dataClass = 'real' } = {}) {
  checkPolicy({ passphrase, dataClass });
  const names = Object.keys(dbs).sort();
  if (names.join() !== [...EXPECTED_DBS].sort().join()) throw new Error(`快照必須恰好包含 ${EXPECTED_DBS.join('、')}`);
  for (const n of names) if (!fs.existsSync(dbs[n])) throw new Error(`找不到 ${n} 資料庫：${dbs[n]}`);
  const dir = path.join(outRoot, `snapshot-${stamp()}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  // 1. 全部上寫入鎖
  const locks = [];
  try {
    for (const n of EXPECTED_DBS) {
      const l = new DatabaseSync(dbs[n]);
      l.exec('PRAGMA busy_timeout = 10000');
      l.exec('BEGIN IMMEDIATE');
      locks.push(l);
    }
    const lockedAt = new Date().toISOString();
    // 2. 在鎖住期間逐一 online backup 到暫存檔
    const tmps = {};
    let sqlite_version = null;
    for (const n of EXPECTED_DBS) {
      const src = new DatabaseSync(dbs[n], { readOnly: true });
      sqlite_version = src.prepare('select sqlite_version() v').get().v;
      tmps[n] = path.join(dir, `${n}.db.tmp`);
      await backup(src, tmps[n]);
      src.close();
    }
    // 3. 放鎖（沒有任何寫入，ROLLBACK 即可）
    for (const l of locks.splice(0)) { l.exec('ROLLBACK'); l.close(); }
    // 4. 壓縮、加密、寫 manifest
    const files = [];
    for (const n of EXPECTED_DBS) {
      let buf = zlib.gzipSync(fs.readFileSync(tmps[n]), { level: 9 });
      fs.rmSync(tmps[n]);
      if (passphrase) buf = encrypt(buf, passphrase);
      const file = `${n}.db.gz${passphrase ? '.enc' : ''}`;
      fs.writeFileSync(path.join(dir, file), buf, { mode: 0o600 });
      files.push({ db: n, file, sha256: sha(buf), bytes: buf.length });
    }
    const manifest = {
      format: 2, created_at: new Date().toISOString(), consistent_at: lockedAt, sqlite_version,
      encrypted: !!passphrase, data_class: passphrase ? dataClass : 'synthetic',
      ...(passphrase ? {} : { note: SYNTHETIC_ONLY_NOTE }),
      restore_order: RESTORE_ORDER, files,
    };
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    const pruned = prune(outRoot, keepDays, path.basename(dir));
    return { dir, manifest, pruned };
  } catch (e) {
    for (const l of locks) { try { l.exec('ROLLBACK'); l.close(); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

export function prune(outRoot, keepDays, keep = null) {
  if (!keepDays || keepDays <= 0) return [];
  const cutoff = Date.now() - keepDays * 86400_000;
  const gone = [];
  for (const d of fs.readdirSync(outRoot)) {
    if (!d.startsWith('snapshot-') || d === keep) continue;
    const p = path.join(outRoot, d);
    if (fs.statSync(p).mtimeMs < cutoff) { fs.rmSync(p, { recursive: true, force: true }); gone.push(d); }
  }
  return gone;
}

export function readManifest(snapshotDir) {
  const m = JSON.parse(fs.readFileSync(path.join(snapshotDir, 'manifest.json'), 'utf8'));
  const dbs = (m.files || []).map(f => f.db);
  if (dbs.length !== EXPECTED_DBS.length || [...dbs].sort().join() !== [...EXPECTED_DBS].sort().join()) {
    throw new Error(`manifest 必須恰好一組完整檔案（${EXPECTED_DBS.join('、')}），實際：${dbs.join('、') || '無'}`);
  }
  for (const f of m.files) {
    if (path.basename(f.file) !== f.file) throw new Error(`manifest 檔名不合法：${f.file}`);
    if (!fs.existsSync(path.join(snapshotDir, f.file))) throw new Error(`缺檔：${f.file}`);
  }
  return m;
}

const SIDE = ['', '-wal', '-shm'];

// targets: { tutor, research, admin }；opts.isServiceRunning() 回傳 true 時拒絕
// opts._hooks（只供測試）：{ beforeSwitch(name) }
export function restore(snapshotDir, targets, { passphrase = '', force = false, isServiceRunning = () => false, _hooks = {} } = {}) {
  // ── 預檢 ──
  const manifest = readManifest(snapshotDir);
  if (manifest.encrypted && !passphrase) throw new Error('這份備份有加密，需要 BACKUP_PASSPHRASE');
  for (const n of EXPECTED_DBS) if (!targets[n]) throw new Error(`缺少還原目標：${n}`);
  if (isServiceRunning()) throw new Error('student-api 仍在執行（租約有效），請先停止服務');
  for (const n of EXPECTED_DBS) {
    const dir = path.dirname(targets[n]);
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    if (fs.existsSync(targets[n]) && !force) throw new Error(`${targets[n]} 已存在；確認服務已停止後加 --force`);
  }
  // ── 暫存與驗證（全部通過才動任何正式檔）──
  const staged = {};
  const cleanupStaged = () => { for (const t of Object.values(staged)) fs.rmSync(t, { force: true }); };
  try {
    for (const f of manifest.files) {
      const buf = fs.readFileSync(path.join(snapshotDir, f.file));
      if (sha(buf) !== f.sha256) throw new Error(`${f.file} 校驗碼不符`);
      const raw = zlib.gunzipSync(manifest.encrypted ? decrypt(buf, passphrase) : buf);
      const tmp = `${targets[f.db]}.restore-tmp`;
      // 0660：tutor 資料夾由 student-api 與 admin 共用群組；研究與管理資料夾本身是 700，檔案權限不會放寬存取
      fs.writeFileSync(tmp, raw, { mode: 0o660 });
      staged[f.db] = tmp;
      const chk = new DatabaseSync(tmp, { readOnly: true });
      try {
        const ok = Object.values(chk.prepare('PRAGMA integrity_check').get())[0];
        if (ok !== 'ok') throw new Error(`${f.db} integrity_check 失敗`);
        const have = new Set(chk.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
        for (const t of REQUIRED_TABLES[f.db]) if (!have.has(t)) throw new Error(`${f.db} 缺少資料表 ${t}`);
      } finally { chk.close(); }
    }
  } catch (e) { cleanupStaged(); throw e; }

  // ── 可回滾的切換 ──
  const ts = stamp();
  const journal = [];   // { name, moved: [[from, to]], placed }
  try {
    for (const name of RESTORE_ORDER) {
      if (_hooks.beforeSwitch) _hooks.beforeSwitch(name);
      const target = targets[name];
      const entry = { name, moved: [], placed: false };
      journal.push(entry);
      for (const ext of SIDE) {
        if (fs.existsSync(target + ext)) {
          const aside = `${target}.pre-restore-${ts}${ext}`;
          fs.renameSync(target + ext, aside);
          entry.moved.push([target + ext, aside]);
        }
      }
      fs.renameSync(staged[name], target);
      entry.placed = true;
    }
  } catch (e) {
    for (const entry of journal.reverse()) {
      const target = targets[entry.name];
      if (entry.placed) fs.rmSync(target, { force: true });
      for (const ext of ['-wal', '-shm']) if (!entry.moved.some(([f]) => f === target + ext)) fs.rmSync(target + ext, { force: true });
      for (const [from, aside] of entry.moved) fs.renameSync(aside, from);
    }
    cleanupStaged();
    throw new Error(`還原失敗，已恢復原狀：${e.message}`);
  }
  return { restored: RESTORE_ORDER, manifest, kept_suffix: `.pre-restore-${ts}` };
}
