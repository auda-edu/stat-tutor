// 備份 → 還原到新目錄（合成資料）。切換由 deploy/restore-switch.sh 執行，見 restore-switch.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { studentEnv, Tab, tmpDir } from './helpers.js';
import { openResearchDb } from '../src/db/research.js';
import { openAdminDb, recordUnlock } from '../src/db/admin.js';
import { snapshot, restoreToDir, prune, readManifest, BackupPolicyError, SYNTHETIC_ONLY_NOTE, RESTORED_MARKER } from '../src/core/backup.js';
import { maintenancePath, assertNotInMaintenance, MaintenanceError } from '../src/core/maintenance.js';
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
const newOut = () => path.join(tmpDir(), 'restored');
const outFiles = out => ({ tutor: path.join(out, 'tutor', 'tutor.db'), research: path.join(out, 'research', 'research.db'), admin: path.join(out, 'admin', 'admin.db') });

// 目錄樹的完整內容（路徑 → 位元組），用來確認使用中的資料完全沒被動到
function treeBytes(dir) {
  const out = {};
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out[path.relative(dir, p)] = fs.readFileSync(p).toString('base64'); } };
  walk(dir);
  return out;
}

for (const passphrase of ['', 'test-passphrase']) {
  test(`備份與還原到新目錄${passphrase ? '（加密）' : '（明文，僅限合成資料）'}：三庫同批快照，內容一致`, async () => {
    const { env, rdb, adb, paths } = await populated();
    const snap = await snapshot(paths, tmpDir(), { passphrase, dataClass: 'synthetic' });
    assert.deepEqual(snap.manifest.files.map(f => f.db), ['tutor', 'research', 'admin']);
    assert.equal(snap.manifest.encrypted, !!passphrase);
    if (!passphrase) { assert.equal(snap.manifest.note, SYNTHETIC_ONLY_NOTE); assert.equal(snap.manifest.data_class, 'synthetic'); }
    const out = newOut();
    if (passphrase) {
      assert.throws(() => restoreToDir(snap.dir, out), /BACKUP_PASSPHRASE/);
      assert.throws(() => restoreToDir(snap.dir, out, { passphrase: 'wrong' }));
      assert.ok(!fs.existsSync(out), '失敗時刪除本次建立的輸出目錄');
    }
    const r = restoreToDir(snap.dir, out, { passphrase });
    const f = outFiles(out);
    assert.equal(count(f.tutor, 'SELECT COUNT(*) n FROM turns'), env.db.prepare('SELECT COUNT(*) n FROM turns').get().n);
    assert.equal(count(f.research, 'SELECT COUNT(*) n FROM codes'), 1);
    assert.equal(count(f.admin, 'SELECT COUNT(*) n FROM unlock_events'), 1);
    const info = JSON.parse(fs.readFileSync(path.join(out, RESTORED_MARKER), 'utf8'));
    assert.equal(info.verified, true);
    assert.equal(info.snapshot, path.basename(snap.dir));
    assert.deepEqual(r.info.files.map(x => x.db), ['tutor', 'research', 'admin']);
    // 輸出目錄必須是新的
    assert.throws(() => restoreToDir(snap.dir, out, { passphrase }), /已存在/);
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
  const out = newOut();
  restoreToDir(snap.dir, out);
  const f = outFiles(out);
  const a = count(f.tutor, 'SELECT COUNT(*) n FROM tick'), b = count(f.research, 'SELECT COUNT(*) n FROM tick');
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
  const out = newOut();
  assert.throws(() => restoreToDir(snap.dir, out), /缺檔/);
  assert.ok(!fs.existsSync(out));
});

test('第二個庫驗證失敗：輸出目錄整個刪除，沒有留下不完整的還原', async () => {
  const { paths } = await populated();
  const snap = await snapshot(paths, tmpDir(), { dataClass: 'synthetic' });
  const f = path.join(snap.dir, 'research.db.gz');
  const buf = fs.readFileSync(f); buf[buf.length - 5] ^= 0xff; fs.writeFileSync(f, buf);
  const out = newOut();
  assert.throws(() => restoreToDir(snap.dir, out), /校驗碼/);
  assert.ok(!fs.existsSync(out));
  assert.ok(fs.readdirSync(path.dirname(out)).length === 0);
});

test('保留期：超過天數的快照會被刪除', () => {
  const out = tmpDir();
  const old = path.join(out, 'snapshot-old'); fs.mkdirSync(old);
  const past = new Date(Date.now() - 40 * 86400_000); fs.utimesSync(old, past, past);
  fs.mkdirSync(path.join(out, 'snapshot-new'));
  assert.deepEqual(prune(out, 30), ['snapshot-old']);
  assert.ok(fs.existsSync(path.join(out, 'snapshot-new')));
});

// ── 還原 CLI 永遠不碰使用中的資料目錄 ──
const runRestoreCli = (args, env) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/restore.js', ...args],
  { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30000 });

test('還原 CLI：服務照常執行、資料持續寫入時，使用中的資料目錄完全不變', async () => {
  const { env, paths, rdb, adb } = await populated();
  const snap = await snapshot(paths, tmpDir(), { dataClass: 'synthetic' });
  // 服務仍在執行並且有新寫入（還原不需要停機，也不看租約）
  const tab = await Tab.open(env);
  await tab.answer('第二位學生的作答');
  for (const d of [env.db, rdb, adb]) d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const live = env.dir;
  const before = treeBytes(live);
  const restoreRoot = tmpDir();
  const cliEnv = { TUTOR_DB_PATH: paths.tutor, RESEARCH_DB_PATH: paths.research, ADMIN_DB_PATH: paths.admin, RESTORE_ROOT: restoreRoot };
  const r = runRestoreCli([snap.dir], cliEnv);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const res = JSON.parse(r.stdout.split('\n')[0]);
  assert.match(res.name, /^restored-/);
  assert.equal(path.dirname(res.restored_to), path.resolve(restoreRoot));
  assert.ok(fs.existsSync(path.join(res.restored_to, RESTORED_MARKER)));
  assert.deepEqual(treeBytes(live), before, '使用中的資料目錄被改動了');
  // 輸出目錄與使用中的資料重疊時拒絕（在資料目錄內、就是資料目錄、或包含資料目錄）
  for (const out of [path.join(live, 'restored-x'), path.dirname(paths.tutor), path.dirname(live)]) {
    const bad = runRestoreCli([snap.dir, '--out', out], cliEnv);
    assert.equal(bad.status, 1, out + bad.stdout);
    assert.match(bad.stderr, /重疊/);
  }
  assert.deepEqual(treeBytes(live), before, '拒絕後使用中的資料目錄仍不變');
  // 已存在的目錄拒絕（不覆寫）
  const again = runRestoreCli([snap.dir, '--out', res.restored_to], cliEnv);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /已存在/);
  assert.ok(fs.existsSync(path.join(res.restored_to, RESTORED_MARKER)), '已存在的目錄不能被刪');
});

// ── 應用層維護鎖 ──
test('維護期間兩個服務都拒絕啟動；備份也拒絕', async () => {
  const dir = tmpDir();
  const tutor = path.join(dir, 'tutor', 'tutor.db');
  fs.mkdirSync(path.dirname(tutor), { recursive: true });
  fs.writeFileSync(maintenancePath(tutor), '{"by":"restore-switch"}');
  assert.throws(() => assertNotInMaintenance(tutor), MaintenanceError);
  const env = { ...process.env, DATA_DIR: dir, CONTENT_DIR: path.join(ROOT, 'content.example'), HASH_PEPPER: 'maint-pepper-0123456789', STUDENT_PORT: '0', ADMIN_PORT: '0' };
  for (const entry of ['src/student/main.js', 'src/admin/main.js']) {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', entry], { cwd: ROOT, env, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 1, entry + r.stdout + r.stderr);
    assert.match(r.stdout, /"error":"maintenance"/);
  }
  assert.ok(!fs.existsSync(tutor), '維護期間不應建立資料庫');

  const { paths } = await populated();
  fs.writeFileSync(maintenancePath(paths.tutor), '{}');
  await assert.rejects(snapshot(paths, tmpDir(), { dataClass: 'synthetic' }), MaintenanceError);
});

test('還原輸出的 mode 與 GID 明確設定（umask 077 下仍正確）', { skip: process.platform === 'win32' && '需要 POSIX 權限' }, async () => {
  const { paths } = await populated();
  const snap = await snapshot(paths, tmpDir(), { dataClass: 'synthetic' });
  const old = process.umask(0o077);
  try {
    const out = newOut();
    const gid = process.getgid();
    restoreToDir(snap.dir, out, { gid });
    const m = p => fs.statSync(p).mode & 0o7777;
    for (const f of Object.values(outFiles(out))) { assert.equal(m(f), 0o660, f); assert.equal(fs.statSync(f).gid, gid); }
    assert.equal(m(path.join(out, 'tutor')), 0o2770);
    assert.equal(m(path.join(out, 'research')), 0o700);
    assert.equal(m(path.join(out, 'admin')), 0o700);
    assert.equal(m(out), 0o750);
  } finally { process.umask(old); }
});

test('結構版本不符的快照拒絕還原', async () => {
  const { paths } = await populated();
  const d = new DatabaseSync(paths.research); d.exec('PRAGMA user_version = 1'); d.close();
  const snap = await snapshot(paths, tmpDir(), { dataClass: 'synthetic' });
  const out = newOut();
  assert.throws(() => restoreToDir(snap.dir, out), /結構版本/);
  assert.ok(!fs.existsSync(out));
});

test('寫入探測：只寫入可辨識的探測表，業務資料與結構版本不變', async () => {
  const { paths, rdb, adb } = await populated();
  const tables = f => { const d = new DatabaseSync(f, { readOnly: true }); try { return d.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name); } finally { d.close(); } };
  const before = { research: tables(paths.research), admin: tables(paths.admin), codes: count(paths.research, 'SELECT COUNT(*) n FROM codes'), audit: count(paths.admin, 'SELECT COUNT(*) n FROM audit_log') };
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/write-probe.js'], { cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, STAT_TUTOR_SERVICE: 'admin', RESEARCH_DB_PATH: paths.research, ADMIN_DB_PATH: paths.admin } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"write_probe":"ok"/);
  for (const f of [paths.research, paths.admin]) {
    const d = new DatabaseSync(f, { readOnly: true });
    const rows = d.prepare('SELECT kind, service FROM ops_write_probe').all().map(x => ({ ...x }));
    assert.deepEqual(rows, [{ kind: 'restore-switch-write-probe', service: 'admin' }]);
    assert.equal(d.prepare('PRAGMA user_version').get().user_version > 0, true);
    d.close();
  }
  assert.deepEqual(tables(paths.research), [...before.research, 'ops_write_probe'].sort());
  assert.deepEqual(tables(paths.admin), [...before.admin, 'ops_write_probe'].sort());
  assert.equal(count(paths.research, 'SELECT COUNT(*) n FROM codes'), before.codes);
  assert.equal(count(paths.admin, 'SELECT COUNT(*) n FROM audit_log'), before.audit);
  rdb.close(); adb.close();
  const bad = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/write-probe.js'], { cwd: ROOT, encoding: 'utf8',
    env: { ...process.env, STAT_TUTOR_SERVICE: 'student', TUTOR_DB_PATH: path.join(tmpDir(), 'nope', 'tutor.db') } });
  assert.equal(bad.status, 1);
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
