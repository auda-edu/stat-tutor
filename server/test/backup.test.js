// 備份 → 還原（合成資料）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { studentEnv, Tab, tmpDir } from './helpers.js';
import { openResearchDb } from '../src/db/research.js';
import { openAdminDb, recordUnlock } from '../src/db/admin.js';
import { snapshot, restore, prune, readManifest, BackupPolicyError, SYNTHETIC_ONLY_NOTE } from '../src/core/backup.js';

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

test('student-api 仍在執行（租約有效）時拒絕還原', async () => {
  const { targets, before, snapB } = await deployed();
  assert.throws(() => restore(snapB.dir, targets, { force: true, isServiceRunning: () => true }), /停止服務/);
  assertUnchanged(targets, before);
});

test('保留期：超過天數的快照會被刪除', () => {
  const out = tmpDir();
  const old = path.join(out, 'snapshot-old'); fs.mkdirSync(old);
  const past = new Date(Date.now() - 40 * 86400_000); fs.utimesSync(old, past, past);
  fs.mkdirSync(path.join(out, 'snapshot-new'));
  assert.deepEqual(prune(out, 30), ['snapshot-old']);
  assert.ok(fs.existsSync(path.join(out, 'snapshot-new')));
});
