// 備份 → 還原（合成資料）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { studentEnv, loginStudent, rid, tmpDir } from './helpers.js';
import { openResearchDb } from '../src/db/research.js';
import { snapshot, restore, prune } from '../src/core/backup.js';

async function populated() {
  const env = await studentEnv();
  const c = await loginStudent(env);
  const s = (await c.post('/api/sessions', { concept: 'p', mode: 'pre' })).json.session;
  await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: '在虛無假設為真時得到一樣極端資料的機率' });
  const researchPath = path.join(env.dir, 'research', 'research.db');
  const rdb = openResearchDb(researchPath);
  rdb.prepare("INSERT INTO codes VALUES ('FAKE001','R001','2026-12-12')").run();
  rdb.prepare("INSERT INTO unlock_events(course_id, actor, evidence, at) VALUES ('c','ra1','e','t')").run();
  return { env, rdb, dbs: { tutor: env.cfg.tutorDbPath, research: researchPath } };
}

for (const passphrase of ['', 'test-passphrase']) {
  test(`備份與還原${passphrase ? '（加密）' : ''}：兩庫同批快照，內容一致`, async () => {
    const { env, rdb, dbs } = await populated();
    const out = tmpDir();
    // 服務運作中（連線開著、WAL 有資料）也能 online backup
    const snap = await snapshot(dbs, out, { passphrase });
    assert.deepEqual(snap.manifest.files.map(f => f.db), ['tutor', 'research']);
    assert.equal(snap.manifest.encrypted, !!passphrase);
    assert.deepEqual(snap.manifest.restore_order, ['research', 'tutor']);
    const turnsBefore = env.db.prepare('SELECT COUNT(*) n FROM turns').get().n;
    // 還原到新位置
    const dest = tmpDir();
    const targets = { tutor: path.join(dest, 'tutor', 'tutor.db'), research: path.join(dest, 'research', 'research.db') };
    if (passphrase) assert.throws(() => restore(snap.dir, targets), /BACKUP_PASSPHRASE/);
    if (passphrase) assert.throws(() => restore(snap.dir, targets, { passphrase: 'wrong' }));
    const r = restore(snap.dir, targets, { passphrase });
    assert.deepEqual(r.restored, ['research', 'tutor']);
    const t = new DatabaseSync(targets.tutor), rr = new DatabaseSync(targets.research);
    assert.equal(t.prepare('SELECT COUNT(*) n FROM turns').get().n, turnsBefore);
    assert.equal(t.prepare('SELECT COUNT(*) n FROM api_calls').get().n, 1);
    assert.equal(rr.prepare('SELECT research_code FROM codes').get().research_code, 'R001');
    assert.equal(rr.prepare('SELECT COUNT(*) n FROM unlock_events').get().n, 1);
    t.close(); rr.close(); rdb.close();
    // 目標已存在時，沒有 --force 不覆寫
    assert.throws(() => restore(snap.dir, targets, { passphrase }), /已存在/);
    const again = restore(snap.dir, targets, { passphrase, force: true });
    assert.deepEqual(again.restored, ['research', 'tutor']);
    assert.ok(fs.readdirSync(path.dirname(targets.tutor)).some(f => f.includes('pre-restore')));
  });
}

test('校驗碼不符時拒絕還原，且不動既有檔案', async () => {
  const { dbs } = await populated();
  const out = tmpDir();
  const snap = await snapshot(dbs, out);
  const f = path.join(snap.dir, 'tutor.db.gz');
  const buf = fs.readFileSync(f); buf[buf.length - 1] ^= 0xff; fs.writeFileSync(f, buf);
  const dest = tmpDir();
  assert.throws(() => restore(snap.dir, { tutor: path.join(dest, 't.db'), research: path.join(dest, 'r.db') }), /校驗碼/);
  assert.deepEqual(fs.readdirSync(dest).filter(x => x.endsWith('.db')), []);
});

test('保留期：超過天數的快照會被刪除', () => {
  const out = tmpDir();
  const old = path.join(out, 'snapshot-old'); fs.mkdirSync(old);
  const past = new Date(Date.now() - 40 * 86400_000); fs.utimesSync(old, past, past);
  fs.mkdirSync(path.join(out, 'snapshot-new'));
  assert.deepEqual(prune(out, 30), ['snapshot-old']);
  assert.ok(fs.existsSync(path.join(out, 'snapshot-new')));
});
