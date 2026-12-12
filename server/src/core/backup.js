// 備份與還原。
//
// 快照：先對每個資料庫各開一條連線並 BEGIN IMMEDIATE（取得寫入鎖，其他寫入者暫停等待），
// 全部鎖到之後才逐一 online backup，最後一起放鎖。所以所有庫的快照對應同一個時間點。
// 寫入者被擋的時間約等於備份耗時（小型資料庫為毫秒級）；它們的 busy_timeout 是 5 秒。
//
// manifest 必須恰好包含一組完整檔案（EXPECTED_DBS 每個一次，不多不少）。
//
// 還原（restore）：
//   1. 預檢：manifest、目標資料夾可寫、目標已存在時需要 force
//   2. 建立維護鎖（tutor 資料夾的 MAINTENANCE；兩個服務啟動時都會拒絕）
//   3. 確認 student-api 與 admin 都已停止（讀兩個資料庫的租約；狀態未知或讀取出錯一律停止操作）
//   4. 解密、解壓到各目標資料夾內的新目錄 restore-staging-<時間>/，integrity_check、必要資料表、結構版本；
//      明確設定 mode 0660 與 GID（不依賴 umask）
//   5. 切換前再確認一次兩個服務都停止
//   6. 依序（研究 → 管理 → 學生）切換：原檔（主檔、-wal、-shm）逐一搬到 pre-restore-<時間>/，再把新檔放上；
//      每一步都寫進維護鎖的 journal
//   7. 任何一步失敗：依 journal 反向復原——只把本次放上的新檔移回暫存目錄、只把已移出的原檔搬回，
//      絕不刪除沒動過的原檔。確實復原後才回報「已恢復原狀」並解除維護鎖；
//      復原本身失敗時保留維護鎖（服務維持無法啟動），錯誤訊息列出所有檔案的位置。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';
import { beginMaintenance, writeMaintenance, endMaintenance } from './maintenance.js';

const MAGIC = Buffer.from('STB1');
export const EXPECTED_DBS = ['tutor', 'research', 'admin'];
export const RESTORE_ORDER = ['research', 'admin', 'tutor'];
export const REQUIRED_TABLES = { tutor: ['sessions', 'turns'], research: ['consent', 'codes'], admin: ['staff', 'unlock_events', 'audit_log'] };
export const SYNTHETIC_ONLY_NOTE = '未加密：僅限合成資料';

export const EXPECTED_SCHEMA = { tutor: 2, research: 2, admin: 1 };
export const LEASES = { tutor: 'student-api', admin: 'admin' };
export const RESTORED_MODE = 0o660;

export class BackupPolicyError extends Error {}
export class ServiceStateError extends Error {}
export class RestoreError extends Error {}
export class RestoreRollbackError extends Error {}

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

const SIDE = ['', '-wal', '-shm'];

// 讀一個資料庫的租約狀態：'stopped' | 'running'；讀不到就丟 ServiceStateError（狀態未知 → 停止操作）
export function serviceState(file, leaseName, leaseMs) {
  if (!fs.existsSync(file)) return 'stopped';   // 尚未建立：服務從未在這個資料卷上執行
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const r = db.prepare('SELECT heartbeat_at FROM instance_lease WHERE name = ?').get(leaseName);
    return r && Date.now() - r.heartbeat_at < leaseMs ? 'running' : 'stopped';
  } catch (e) {
    throw new ServiceStateError(`無法判斷 ${leaseName} 是否停止（${path.basename(file)}：${e.message}），停止還原`);
  } finally { try { db?.close(); } catch {} }
}

export function assertServicesStopped(targets, leaseMs) {
  for (const [db, lease] of Object.entries(LEASES)) {
    if (serviceState(targets[db], lease, leaseMs) !== 'stopped') {
      throw new ServiceStateError(`${lease} 仍在執行（租約有效），請先停止 student-api 與 admin`);
    }
  }
}

function setOwnership(file, gid) {
  fs.chmodSync(file, RESTORED_MODE);
  if (gid != null && process.platform !== 'win32') fs.chownSync(file, -1, gid);
}

// targets: { tutor, research, admin }
// opts.gid：還原檔的群組（部署時為 SHARED_GID）；opts._hooks（只供測試）：beforeMove(path)、beforePlace(name)、beforeSwitch(name)
export function restore(snapshotDir, targets, { passphrase = '', force = false, leaseMs = 30000, gid = null, _hooks = {} } = {}) {
  // ── 1. 預檢 ──
  const manifest = readManifest(snapshotDir);
  if (manifest.encrypted && !passphrase) throw new Error('這份備份有加密，需要 BACKUP_PASSPHRASE');
  for (const n of EXPECTED_DBS) if (!targets[n]) throw new Error(`缺少還原目標：${n}`);
  for (const n of EXPECTED_DBS) {
    const dir = path.dirname(targets[n]);
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    if (fs.existsSync(targets[n]) && !force) throw new Error(`${targets[n]} 已存在；確認服務已停止後加 --force`);
  }
  const ts = stamp();
  const stagingDir = n => path.join(path.dirname(targets[n]), `restore-staging-${ts}`);
  const asideDir = n => path.join(path.dirname(targets[n]), `pre-restore-${ts}`);

  // ── 2. 維護鎖 ──
  const lock = beginMaintenance(targets.tutor, { snapshot: path.basename(snapshotDir), targets });
  const state = { snapshot: path.basename(snapshotDir), targets, started_at: new Date().toISOString(), status: 'checking', journal: [] };
  const save = () => writeMaintenance(lock, state);
  const cleanupStaging = () => { for (const n of EXPECTED_DBS) fs.rmSync(stagingDir(n), { recursive: true, force: true }); };
  try {
    save();
    // ── 3. 兩個服務都必須停止 ──
    assertServicesStopped(targets, leaseMs);

    // ── 4. 暫存到新目錄並驗證 ──
    state.status = 'staging'; save();
    const staged = {};
    for (const f of manifest.files) {
      const buf = fs.readFileSync(path.join(snapshotDir, f.file));
      if (sha(buf) !== f.sha256) throw new Error(`${f.file} 校驗碼不符`);
      const raw = zlib.gunzipSync(manifest.encrypted ? decrypt(buf, passphrase) : buf);
      fs.mkdirSync(stagingDir(f.db), { recursive: true });
      const tmp = path.join(stagingDir(f.db), path.basename(targets[f.db]));
      fs.writeFileSync(tmp, raw);
      setOwnership(tmp, gid);
      staged[f.db] = tmp;
      const chk = new DatabaseSync(tmp, { readOnly: true });
      try {
        const ok = Object.values(chk.prepare('PRAGMA integrity_check').get())[0];
        if (ok !== 'ok') throw new Error(`${f.db} integrity_check 失敗`);
        const have = new Set(chk.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name));
        for (const t of REQUIRED_TABLES[f.db]) if (!have.has(t)) throw new Error(`${f.db} 缺少資料表 ${t}`);
        const v = chk.prepare('PRAGMA user_version').get().user_version;
        if (v !== EXPECTED_SCHEMA[f.db]) throw new Error(`${f.db} 結構版本 ${v}，需要 ${EXPECTED_SCHEMA[f.db]}`);
      } finally { chk.close(); }
    }

    // ── 5. 切換前再確認一次 ──
    assertServicesStopped(targets, leaseMs);

    // ── 6. 切換 ──
    state.status = 'switching'; save();
    try {
      for (const name of RESTORE_ORDER) {
        if (_hooks.beforeSwitch) _hooks.beforeSwitch(name);
        const target = targets[name];
        for (const ext of SIDE) {
          const from = target + ext;
          if (!fs.existsSync(from)) continue;
          if (_hooks.beforeMove) _hooks.beforeMove(from);
          fs.mkdirSync(asideDir(name), { recursive: true });
          const to = path.join(asideDir(name), path.basename(from));
          fs.renameSync(from, to);
          state.journal.push({ op: 'moved', from, to }); save();
        }
        if (_hooks.beforePlace) _hooks.beforePlace(name);
        fs.renameSync(staged[name], target);
        state.journal.push({ op: 'placed', path: target, staged: staged[name] }); save();
      }
    } catch (e) {
      rollback(state, save, e);   // 成功復原才會回到這裡
      cleanupStaging();
      for (const n of EXPECTED_DBS) { try { fs.rmdirSync(asideDir(n)); } catch {} }
      endMaintenance(lock);
      throw new RestoreError(`還原失敗，已恢復原狀：${e.message}`);
    }
    state.status = 'done'; save();
    cleanupStaging();
    endMaintenance(lock);
    return { restored: RESTORE_ORDER, manifest, kept: EXPECTED_DBS.map(asideDir).filter(d => fs.existsSync(d)) };
  } catch (e) {
    if (e instanceof RestoreError || e instanceof RestoreRollbackError) throw e;
    // 切換前的失敗：正式檔案都沒動過
    cleanupStaging();
    endMaintenance(lock);
    throw e;
  }
}

// 依 journal 反向復原。只移動本次搬過的檔案；任何一步失敗就保留維護鎖並列出檔案位置。
function rollback(state, save, cause) {
  state.status = 'rolling_back'; state.cause = String(cause && cause.message); save();
  const problems = [];
  for (const j of [...state.journal].reverse()) {
    try {
      if (j.op === 'placed') {
        if (fs.existsSync(j.staged)) throw new Error(`暫存位置已有檔案：${j.staged}`);
        fs.renameSync(j.path, j.staged);           // 本次放上的新檔移回暫存目錄（不刪除）
      } else if (j.op === 'moved') {
        if (fs.existsSync(j.from)) throw new Error(`原位置已有檔案，不覆寫：${j.from}`);
        fs.renameSync(j.to, j.from);               // 已移出的原檔搬回
      }
      j.undone = true; save();
    } catch (e) { problems.push(`${j.op} ${j.from || j.path}：${e.message}`); }
  }
  // 確認：每個搬過的原檔都回到原位
  for (const j of state.journal) if (j.op === 'moved' && !fs.existsSync(j.from)) problems.push(`原檔未回到原位：${j.from}（在 ${j.to}）`);
  if (problems.length) {
    state.status = 'rollback_failed'; state.problems = problems; save();
    const where = state.journal.map(j => j.op === 'moved' ? `原檔 ${j.from} ← 可能在 ${j.to}` : `新檔 ${j.path}（暫存 ${j.staged}）`).join('\n  ');
    throw new RestoreRollbackError(`還原失敗，且復原未完成；維護鎖保留，服務無法啟動。\n原因：${cause.message}\n問題：\n  ${problems.join('\n  ')}\n檔案位置：\n  ${where}`);
  }
  state.status = 'rolled_back'; save();
}
