// 備份 → 還原（合成資料）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { studentEnv, Tab, tmpDir } from './helpers.js';
import { openResearchDb } from '../src/db/research.js';
import { openAdminDb, recordUnlock } from '../src/db/admin.js';
import { snapshot, restore, prune, readManifest, BackupPolicyError, SYNTHETIC_ONLY_NOTE, ServiceStateError, RestoreError, RestoreRollbackError } from '../src/core/backup.js';
import { acquireLease } from '../src/core/lease.js';
import { maintenancePath, beginMaintenance, endMaintenance, assertNotInMaintenance, MaintenanceError } from '../src/core/maintenance.js';
import { spawnSync } from 'node:child_process';
import { ROOT } from './helpers.js';

async function populated() {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  await tab.answer('在虛無假設為真時得到一樣極端資料的機率');
  const paths = { tutor: env.cfg.tutorDbPath, research: path.join(env.dir, 'research', 'research.db'), admin: path.join(env.dir, 'admin', 'admin.db') };
  const rdb = openResearchDb(paths.research);
  rdb.prepare("INSERT INTO codes VALUES ('FAKE001','R001','2026-12-12')").run();
  const adb = openAdminDb(paths.admin);
  recordUnlock(adb, 'c', 'ra1', '測試證據');
  return { env, rdb, adb, paths };
}
const count = (file, sql) => { const d = new DatabaseSync(file, { readOnly: true }); try { return d.prepare(sql).get().n; } finally { d.close(); } };
const freshTargets = () => { const d = tmpDir(); return { tutor: path.join(d, 'tutor', 'tutor.db'), research: path.join(d, 'research', 'research.db'), admin: path.join(d, 'admin', 'admin.db') }; };

for (const passphrase of ['', 'test-passphrase']) {
  test(`備份與還原${passphrase ? '（加密）' : '（明文，僅限合成資料）'}：三庫同批快照，內容一致`, async () => {
    const { env, rdb, adb, paths } = await populated();
    const snap = await snapshot(paths, tmpDir(), { passphrase, dataClass: 'synthetic' });
    assert.deepEqual(snap.manifest.files.map(f => f.db), ['tutor', 'research', 'admin']);
    assert.equal(snap.manifest.encrypted, !!passphrase);
    if (!passphrase) { assert.equal(snap.manifest.note, SYNTHETIC_ONLY_NOTE); assert.equal(snap.manifest.data_class, 'synthetic'); }
    const targets = freshTargets();
    if (passphrase) {
      assert.throws(() => restore(snap.dir, targets), /BACKUP_PASSPHRASE/);
      assert.throws(() => restore(snap.dir, targets, { passphrase: 'wrong' }));
    }
    const r = restore(snap.dir, targets, { passphrase });
    assert.deepEqual(r.restored, ['research', 'admin', 'tutor']);
    assert.equal(count(targets.tutor, 'SELECT COUNT(*) n FROM turns'), env.db.prepare('SELECT COUNT(*) n FROM turns').get().n);
    assert.equal(count(targets.research, 'SELECT COUNT(*) n FROM codes'), 1);
    assert.equal(count(targets.admin, 'SELECT COUNT(*) n FROM unlock_events'), 1);
    assert.throws(() => restore(snap.dir, targets, { passphrase }), /已存在/);
    assert.deepEqual(restore(snap.dir, targets, { passphrase, force: true }).restored, ['research', 'admin', 'tutor']);
    rdb.close(); adb.close();
  });
}

test('正式設定（預設 real）缺加密金鑰就拒絕', async () => {
  const { paths } = await populated();
  await assert.rejects(snapshot(paths, tmpDir()), BackupPolicyError);
  await assert.rejects(snapshot(paths, tmpDir(), { dataClass: 'real' }), BackupPolicyError);
  const ok = await snapshot(paths, tmpDir(), { dataClass: 'real', passphrase: 'k' });
  assert.equal(ok.manifest.data_class, 'real');
});

test('備份時有寫入：快照仍是同一時間點（兩庫計數一致）', async () => {
  const { paths } = await populated();
  // 寫入者：每一拍同時寫 tutor 與 research 各一筆（同一拍內同步完成），busy 時跳過
  const w1 = new DatabaseSync(paths.tutor), w2 = new DatabaseSync(paths.research);
  w1.exec('PRAGMA busy_timeout = 0; CREATE TABLE IF NOT EXISTS tick(i)'); w2.exec('PRAGMA busy_timeout = 0; CREATE TABLE IF NOT EXISTS tick(i)');
  let i = 0, busy = 0;
  const timer = setInterval(() => {
    try {
      w1.exec('BEGIN IMMEDIATE'); w2.exec('BEGIN IMMEDIATE');
      w1.prepare('INSERT INTO tick VALUES (?)').run(i); w2.prepare('INSERT INTO tick VALUES (?)').run(i);
      w1.exec('COMMIT'); w2.exec('COMMIT'); i++;
    } catch { busy++; for (const w of [w1, w2]) { try { w.exec('ROLLBACK'); } catch {} } }
  }, 0);
  await new Promise(r => setTimeout(r, 50));
  const snap = await snapshot(paths, tmpDir(), { dataClass: 'synthetic' });
  await new Promise(r => setTimeout(r, 30));
  clearInterval(timer);
  const targets = freshTargets();
  restore(snap.dir, targets);
  const a = count(targets.tutor, 'SELECT COUNT(*) n FROM tick'), b = count(targets.research, 'SELECT COUNT(*) n FROM tick');
  assert.ok(a > 0, '備份前應已有寫入');
  assert.equal(a, b, `兩庫快照不一致：tutor ${a}、research ${b}`);
  assert.ok(i > a, '備份之後寫入仍繼續');
  w1.close(); w2.close();
});

test('manifest 必須恰好一組完整檔案：缺檔、缺庫、重複都拒絕', async () => {
  const { paths } = await populated();
  const snap = await snapshot(paths, tmpDir(), { dataClass: 'synthetic' });
  const mf = path.join(snap.dir, 'manifest.json');
  const orig = fs.readFileSync(mf, 'utf8');
  const m = JSON.parse(orig);
  fs.writeFileSync(mf, JSON.stringify({ ...m, files: m.files.slice(0, 2) }));
  assert.throws(() => readManifest(snap.dir), /恰好一組/);
  fs.writeFileSync(mf, JSON.stringify({ ...m, files: [...m.files, m.files[0]] }));
  assert.throws(() => readManifest(snap.dir), /恰好一組/);
  fs.writeFileSync(mf, orig);
  fs.rmSync(path.join(snap.dir, 'admin.db.gz'));
  assert.throws(() => restore(snap.dir, freshTargets()), /缺檔/);
});

// 既有部署：先還原一次當作「原資料」，再測各種失敗後原資料仍可用
async function deployed() {
  const { paths } = await populated();
  const snapA = await snapshot(paths, tmpDir(), { dataClass: 'synthetic' });
  const targets = freshTargets();
  restore(snapA.dir, targets);
  const before = Object.fromEntries(Object.entries(targets).map(([k, f]) => [k, fs.readFileSync(f)]));
  const snapB = await snapshot(paths, tmpDir(), { dataClass: 'synthetic' });
  return { targets, before, snapB };
}
function assertUnchanged(targets, before) {
  for (const [k, f] of Object.entries(targets)) {
    assert.ok(fs.readFileSync(f).equals(before[k]), `${k} 被改動了`);
    assert.equal(count(f, "SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table'") > 0, true);
    assert.ok(!fs.existsSync(f + '.restore-tmp'), `${k} 暫存檔未清除`);
  }
  assert.equal(count(targets.tutor, 'SELECT COUNT(*) n FROM turns') > 0, true);
}

test('第二個庫驗證失敗：沒有任何目標被動到', async () => {
  const { targets, before, snapB } = await deployed();
  const m = JSON.parse(fs.readFileSync(path.join(snapB.dir, 'manifest.json'), 'utf8'));
  const f = path.join(snapB.dir, 'research.db.gz');
  const buf = fs.readFileSync(f); buf[buf.length - 5] ^= 0xff; fs.writeFileSync(f, buf);
  assert.throws(() => restore(snapB.dir, targets, { force: true }), /校驗碼/);
  assertUnchanged(targets, before);
  assert.ok(m.files.length === 3);
});

test('切換到一半失敗：已切換的全部換回，原資料仍可用', async () => {
  const { targets, before, snapB } = await deployed();
  // research 已切換後，在切 admin 之前失敗
  assert.throws(() => restore(snapB.dir, targets, { force: true, _hooks: { beforeSwitch: n => { if (n === 'admin') throw new Error('模擬磁碟錯誤'); } } }), /已恢復原狀/);
  assertUnchanged(targets, before);
  assert.deepEqual(fs.readdirSync(path.dirname(targets.research)).filter(x => x.includes('pre-restore')), []);
});

test('保留期：超過天數的快照會被刪除', () => {
  const out = tmpDir();
  const old = path.join(out, 'snapshot-old'); fs.mkdirSync(old);
  const past = new Date(Date.now() - 40 * 86400_000); fs.utimesSync(old, past, past);
  fs.mkdirSync(path.join(out, 'snapshot-new'));
  assert.deepEqual(prune(out, 30), ['snapshot-old']);
  assert.ok(fs.existsSync(path.join(out, 'snapshot-new')));
});

// ── 停機判斷與維護鎖 ──
test('只有 admin 在跑時拒絕還原；student-api 在跑時也拒絕；維護鎖會被解除、原資料不動', async () => {
  const { targets, snapB } = await deployed();
  for (const [db, lease] of [['admin', 'admin'], ['tutor', 'student-api']]) {
    const d = new DatabaseSync(targets[db]);
    const id = acquireLease(d, lease);
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const before = Object.fromEntries(Object.entries(targets).map(([k, f]) => [k, fs.readFileSync(f)]));
    assert.throws(() => restore(snapB.dir, targets, { force: true }), e => e instanceof ServiceStateError && e.message.includes(lease));
    assertUnchanged(targets, before);
    assert.ok(!fs.existsSync(maintenancePath(targets.tutor)), '拒絕後應解除維護鎖');
    d.prepare('DELETE FROM instance_lease WHERE instance_id = ?').run(id);
    d.close();
  }
  // 租約已過期（服務當掉）視為停止
  const d = new DatabaseSync(targets.admin);
  acquireLease(d, 'admin', { now: Date.now() - 120000 }); d.close();
  assert.deepEqual(restore(snapB.dir, targets, { force: true }).restored, ['research', 'admin', 'tutor']);
});

test('無法讀取服務狀態時拒絕還原', async () => {
  const { targets, snapB } = await deployed();
  fs.writeFileSync(targets.admin, 'not a sqlite database at all, just junk bytes'.repeat(50));
  const junk = fs.readFileSync(targets.admin);
  assert.throws(() => restore(snapB.dir, targets, { force: true }), e => e instanceof ServiceStateError && /無法判斷/.test(e.message));
  assert.ok(fs.readFileSync(targets.admin).equals(junk));
});

test('已有維護鎖時拒絕還原（可能另一個還原進行中或上次中斷）', async () => {
  const { targets, before, snapB } = await deployed();
  const p = beginMaintenance(targets.tutor, { by: 'test' });
  assert.throws(() => restore(snapB.dir, targets, { force: true }), MaintenanceError);
  assert.ok(fs.existsSync(p), '別人的維護鎖不能被刪');
  assertUnchanged(targets, before);
  endMaintenance(p);
});

test('維護期間兩個服務都拒絕啟動', async () => {
  const dir = tmpDir();
  const tutor = path.join(dir, 'tutor', 'tutor.db');
  const p = beginMaintenance(tutor, { by: 'test' });
  assert.throws(() => assertNotInMaintenance(tutor), MaintenanceError);
  const env = { ...process.env, DATA_DIR: dir, CONTENT_DIR: path.join(ROOT, 'content.example'), HASH_PEPPER: 'maint-pepper-0123456789', STUDENT_PORT: '0', ADMIN_PORT: '0' };
  for (const entry of ['src/student/main.js', 'src/admin/main.js']) {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', entry], { cwd: ROOT, env, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 1, entry + r.stdout + r.stderr);
    assert.match(r.stdout, /"error":"maintenance"/);
  }
  assert.ok(!fs.existsSync(tutor), '維護期間不應建立資料庫');
  endMaintenance(p);
});

test('還原檔的 mode 明確設為 0660（不依賴 umask）', { skip: process.platform === 'win32' && '需要 POSIX 權限' }, async () => {
  const { paths } = await populated();
  const snap = await snapshot(paths, tmpDir(), { dataClass: 'synthetic' });
  const old = process.umask(0o077);
  try {
    const targets = freshTargets();
    restore(snap.dir, targets, { gid: process.getgid() });
    for (const f of Object.values(targets)) assert.equal(fs.statSync(f).mode & 0o777, 0o660, f);
  } finally { process.umask(old); }
});

// ── 回滾：側檔逐檔搬移中途失敗 ──
// 用子程序寫入後直接結束（不 close、不 checkpoint），讓資料只在 -wal 裡
function walOnlyDb(file, rows) {
  const code = `
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(process.argv[1]);
    d.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE IF NOT EXISTS pending_rows(i)');
    for (let i = 0; i < ${rows}; i++) d.prepare('INSERT INTO pending_rows VALUES (?)').run(i);
    process.exit(0);`;
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', code, file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(file + '-wal') && fs.statSync(file + '-wal').size > 0, '應有未 checkpoint 的 -wal');
}

for (const failAt of ['-wal', '-shm']) {
  test(`回滾：tutor 搬移 ${failAt} 時失敗 → 只搬回已移出的檔案、不刪未移動的側檔，未 checkpoint 的資料仍在`, async () => {
    const { targets, snapB } = await deployed();
    walOnlyDb(targets.tutor, 7);
    const sides = ['', '-wal', '-shm'].map(e => [e, fs.existsSync(targets.tutor + e) && fs.readFileSync(targets.tutor + e)]);
    assert.throws(() => restore(snapB.dir, targets, { force: true, _hooks: { beforeMove: f => { if (f === targets.tutor + failAt) throw new Error('模擬搬移失敗'); } } }),
      e => e instanceof RestoreError && /已恢復原狀/.test(e.message));
    // 主檔與 -wal 內容完全相同；-shm 是共享記憶體索引（讀取者會重建），只要求沒被刪
    for (const [e, buf] of sides) {
      if (!buf) continue;
      assert.ok(fs.existsSync(targets.tutor + e), `tutor${e} 不見了`);
      if (e !== '-shm') assert.ok(fs.readFileSync(targets.tutor + e).equals(buf), `tutor${e} 與原本不同`);
    }
    assert.equal(count(targets.tutor, 'SELECT COUNT(*) n FROM pending_rows'), 7);
    assert.ok(!fs.existsSync(maintenancePath(targets.tutor)));
    for (const n of ['tutor', 'research', 'admin']) {
      assert.deepEqual(fs.readdirSync(path.dirname(targets[n])).filter(x => /restore-staging|pre-restore/.test(x)), [], n);
    }
  });
}

test('復原本身失敗：保留維護鎖、服務無法啟動、錯誤列出檔案位置', async () => {
  const { targets, snapB } = await deployed();
  let movedMain = null;
  const err = (() => { try {
    restore(snapB.dir, targets, { force: true, _hooks: {
      beforeMove: f => { if (f === targets.admin) movedMain = f; },
      beforePlace: n => { if (n === 'admin') { fs.writeFileSync(targets.admin, 'someone else wrote here'); throw new Error('模擬放置失敗'); } },
    } });
  } catch (e) { return e; } })();
  assert.ok(err instanceof RestoreRollbackError, String(err));
  assert.match(err.message, /維護鎖保留/);
  assert.match(err.message, /pre-restore-/);
  const lock = maintenancePath(targets.tutor);
  assert.ok(fs.existsSync(lock));
  const st = JSON.parse(fs.readFileSync(lock, 'utf8'));
  assert.equal(st.status, 'rollback_failed');
  assert.ok(st.journal.length >= 2);
  assert.throws(() => assertNotInMaintenance(targets.tutor), MaintenanceError);
  assert.ok(movedMain);
  // 被搬開的 admin 原檔仍完整保存在 pre-restore 目錄
  const aside = st.journal.find(j => j.op === 'moved' && j.from === targets.admin).to;
  assert.ok(count(aside, 'SELECT COUNT(*) n FROM unlock_events') >= 1);
});

test('結構版本不符的快照拒絕還原', async () => {
  const { paths } = await populated();
  const d = new DatabaseSync(paths.research); d.exec('PRAGMA user_version = 1'); d.close();
  const snap = await snapshot(paths, tmpDir(), { dataClass: 'synthetic' });
  assert.throws(() => restore(snap.dir, freshTargets()), /結構版本/);
});

test('備份記錄持鎖時間', async () => {
  const { paths } = await populated();
  const snap = await snapshot(paths, tmpDir(), { dataClass: 'synthetic' });
  assert.ok(Number.isInteger(snap.manifest.lock_held_ms) && snap.manifest.lock_held_ms >= 0);
});

test('備份取不到寫入鎖時放棄並放掉已拿到的鎖', async () => {
  const { paths } = await populated();
  const holder = new DatabaseSync(paths.admin);
  holder.exec('BEGIN IMMEDIATE');
  await assert.rejects(snapshot(paths, tmpDir(), { dataClass: 'synthetic', busyTimeoutMs: 50 }), /忙碌/);
  holder.exec('ROLLBACK'); holder.close();
  const w = new DatabaseSync(paths.tutor); w.exec('PRAGMA busy_timeout = 0'); w.exec('BEGIN IMMEDIATE; ROLLBACK'); w.close();
});
