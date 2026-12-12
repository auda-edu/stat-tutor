// 備份與還原。
//
// 快照：先對每個資料庫各開一條連線並 BEGIN IMMEDIATE（取得寫入鎖，其他寫入者暫停等待），
// 全部鎖到之後才逐一 online backup，最後一起放鎖。所以所有庫的快照對應同一個時間點。
// 寫入者被擋的時間約等於備份耗時（小型資料庫為毫秒級）；它們的 busy_timeout 是 5 秒。
// 維護中（部署層維護鎖或 tutor 資料夾的 MAINTENANCE）時拒絕備份。
//
// manifest 必須恰好包含一組完整檔案（EXPECTED_DBS 每個一次，不多不少）。
//
// 還原（restoreToDir）只做「還原到一個新的、隔離的目錄並驗證」，永遠不碰正在使用的資料目錄：
//   1. 預檢：manifest 完整；輸出目錄必須不存在，且不可與使用中的資料目錄重疊
//   2. 建立輸出目錄（與 DATA_ROOT 相同的結構：tutor/、research/、admin/），明確設定 mode 與 GID（不依賴 umask）
//   3. 校驗碼、解密、解壓；每個庫做 integrity_check、必要資料表、結構版本
//   4. 逐一確認檔案與資料夾的 mode／GID
//   5. 全部通過後最後才寫 RESTORED.json（切換腳本只接受有這個檔的目錄）
//   任何一步失敗就刪除本次建立的輸出目錄（只會是本次新建的目錄）。
// 切換（把整個資料目錄換掉）由部署層的 deploy/restore-switch.sh 執行，以 Docker 的容器狀態判斷服務是否停止。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';
import { assertNotInMaintenance, assertNoDeployLock } from './maintenance.js';

const MAGIC = Buffer.from('STB1');
export const EXPECTED_DBS = ['tutor', 'research', 'admin'];
export const RESTORE_ORDER = ['research', 'admin', 'tutor'];
export const REQUIRED_TABLES = { tutor: ['sessions', 'turns'], research: ['consent', 'codes'], admin: ['staff', 'unlock_events', 'audit_log'] };
export const SYNTHETIC_ONLY_NOTE = '未加密：僅限合成資料';

export const EXPECTED_SCHEMA = { tutor: 2, research: 2, admin: 1 };
export const DB_FILES = { tutor: 'tutor.db', research: 'research.db', admin: 'admin.db' };
export const RESTORED_MODE = 0o660;                                  // 資料庫檔
export const DIR_MODES = { tutor: 0o2770, research: 0o700, admin: 0o700 };   // 與部署時的資料夾權限相同
export const TOP_MODE = 0o750;                                       // 還原目錄本身（換上後即 DATA_ROOT）
export const RESTORED_MARKER = 'RESTORED.json';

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
export async function snapshot(dbs, outRoot, { passphrase = '', keepDays = 30, dataClass = 'real', busyTimeoutMs = 10000 } = {}) {
  checkPolicy({ passphrase, dataClass });
  const names = Object.keys(dbs).sort();
  if (names.join() !== [...EXPECTED_DBS].sort().join()) throw new Error(`快照必須恰好包含 ${EXPECTED_DBS.join('、')}`);
  for (const n of names) if (!fs.existsSync(dbs[n])) throw new Error(`找不到 ${n} 資料庫：${dbs[n]}`);
  assertNoDeployLock();
  assertNotInMaintenance(dbs.tutor);
  const dir = path.join(outRoot, `snapshot-${stamp()}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  // 1. 全部上寫入鎖（拿不到鎖時等待最多 busyTimeoutMs，仍忙碌就放棄並放掉已拿到的鎖）
  const locks = [];
  let lockT0 = 0;
  try {
    for (const n of EXPECTED_DBS) {
      const l = new DatabaseSync(dbs[n]);
      l.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
      try { l.exec('BEGIN IMMEDIATE'); }
      catch (e) { l.close(); throw new Error(`${n} 資料庫忙碌，無法取得寫入鎖（${e.message}）`); }
      locks.push(l);
      if (!lockT0) lockT0 = Date.now();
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
    // 3. 放鎖（沒有任何寫入，ROLLBACK 即可）；記錄持鎖時間
    for (const l of locks.splice(0)) { l.exec('ROLLBACK'); l.close(); }
    const lockHeldMs = Date.now() - lockT0;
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
      format: 2, created_at: new Date().toISOString(), consistent_at: lockedAt, lock_held_ms: lockHeldMs, sqlite_version,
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

const inside = (a, b) => { const r = path.relative(b, a); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const POSIX = process.platform !== 'win32';

function setMode(p, mode, gid) {
  if (gid != null && POSIX) fs.chownSync(p, -1, gid);   // 先改群組再 chmod，setgid 位元才不會被清掉
  fs.chmodSync(p, mode);
}
function checkMode(p, mode, gid) {
  if (!POSIX) return;
  const st = fs.statSync(p);
  if ((st.mode & 0o7777) !== mode) throw new Error(`${p} 權限 ${(st.mode & 0o7777).toString(8)}，應為 ${mode.toString(8)}`);
  if (gid != null && st.gid !== gid) throw new Error(`${p} 群組 ${st.gid}，應為 ${gid}`);
}

function verifyDb(file, name) {
  const chk = new DatabaseSync(file, { readOnly: true });
  try {
    const ok = Object.values(chk.prepare('PRAGMA integrity_check').get())[0];
    if (ok !== 'ok') throw new Error(`${name} integrity_check 失敗`);
    const have = new Set(chk.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
    for (const t of REQUIRED_TABLES[name]) if (!have.has(t)) throw new Error(`${name} 缺少資料表 ${t}`);
    const v = chk.prepare('PRAGMA user_version').get().user_version;
    if (v !== EXPECTED_SCHEMA[name]) throw new Error(`${name} 結構版本 ${v}，需要 ${EXPECTED_SCHEMA[name]}`);
  } finally { chk.close(); }
}

// 還原到新的目錄 outDir（必須不存在）。liveDirs：使用中的資料目錄，輸出目錄不可與它們重疊。
// gid：還原檔與資料夾的群組（部署時為 SHARED_GID）。
export function restoreToDir(snapshotDir, outDir, { passphrase = '', gid = null, liveDirs = [] } = {}) {
  // ── 1. 預檢（還沒建立任何東西）──
  const manifest = readManifest(snapshotDir);
  if (manifest.encrypted && !passphrase) throw new Error('這份備份有加密，需要 BACKUP_PASSPHRASE');
  const out = path.resolve(outDir);
  for (const d of liveDirs.filter(Boolean)) {
    const live = path.resolve(d);
    if (inside(out, live) || inside(live, out)) throw new Error(`輸出目錄 ${out} 與使用中的資料目錄 ${live} 重疊，拒絕還原`);
  }
  if (fs.existsSync(out)) throw new Error(`${out} 已存在：還原只寫到新的目錄`);
  fs.accessSync(path.dirname(out), fs.constants.W_OK);

  // ── 2. 建立輸出目錄（非遞迴：同名目錄若同時被建立就失敗）──
  fs.mkdirSync(out);
  try {
    setMode(out, TOP_MODE, gid);
    const files = {};
    for (const n of EXPECTED_DBS) {
      fs.mkdirSync(path.join(out, n));
      setMode(path.join(out, n), DIR_MODES[n], gid);
      files[n] = path.join(out, n, DB_FILES[n]);
    }
    // ── 3. 解開並驗證 ──
    const restored = [];
    for (const f of manifest.files) {
      const buf = fs.readFileSync(path.join(snapshotDir, f.file));
      if (sha(buf) !== f.sha256) throw new Error(`${f.file} 校驗碼不符`);
      const raw = zlib.gunzipSync(manifest.encrypted ? decrypt(buf, passphrase) : buf);
      fs.writeFileSync(files[f.db], raw, { flag: 'wx' });
      setMode(files[f.db], RESTORED_MODE, gid);
      verifyDb(files[f.db], f.db);
      // 唯讀檢查若留下 -wal／-shm，也設成同樣的權限（不刪除）
      for (const ext of ['-wal', '-shm']) if (fs.existsSync(files[f.db] + ext)) setMode(files[f.db] + ext, RESTORED_MODE, gid);
      restored.push({ db: f.db, path: path.join(f.db, DB_FILES[f.db]), bytes: raw.length, sha256: sha(raw) });
    }
    // ── 4. 確認 mode／GID ──
    checkMode(out, TOP_MODE, gid);
    for (const n of EXPECTED_DBS) { checkMode(path.join(out, n), DIR_MODES[n], gid); checkMode(files[n], RESTORED_MODE, gid); }
    // ── 5. 全部通過才寫標記 ──
    const info = {
      snapshot: path.basename(path.resolve(snapshotDir)), created_at: manifest.created_at, consistent_at: manifest.consistent_at,
      data_class: manifest.data_class, encrypted: manifest.encrypted, schema: EXPECTED_SCHEMA,
      restored_at: new Date().toISOString(), verified: true, files: restored,
    };
    const marker = path.join(out, RESTORED_MARKER);
    fs.writeFileSync(marker, JSON.stringify(info, null, 2), { flag: 'wx' });
    setMode(marker, 0o640, gid);
    return { dir: out, manifest, files, info };
  } catch (e) {
    fs.rmSync(out, { recursive: true, force: true });   // 只刪本次新建的輸出目錄
    throw e;
  }
}
