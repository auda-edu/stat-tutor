// 冪等、attempt、輪次版本與並行（確定性：用 gated 假模型手動控制完成順序）
import test from 'node:test';
import assert from 'node:assert/strict';
import { studentEnv, rid, Tab, client, makeStudentApp } from './helpers.js';
import { openTutorDb } from '../src/db/tutor.js';
import { FakeModel } from '../src/core/model.js';
import { acquireLease, LeaseHeldError, LeaseLostError, releaseLease, heartbeat } from '../src/core/lease.js';
import { TutorEngine } from '../src/core/engine.js';
import { SchemaMismatchError } from '../src/db/sqlite.js';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { tmpDir } from './helpers.js';

const VAGUE = 'p 值就是兩組沒有差異的機率。';
const GOOD = '在虛無假設為真的前提下，因抽樣變異得到一樣極端或更極端資料的機率。';

// 只存一組有效回合：每個輪次版本恰好一個學生回合，且版本連續
function assertSingleTrack(db, sessionId) {
  const rows = db.prepare("SELECT turn_version v FROM turns WHERE session_id = ? AND role = 'student' ORDER BY seq").all(sessionId).map(r => r.v);
  rows.forEach((v, i) => assert.equal(v, i, `學生回合版本不連續：${rows}`));
  const s = db.prepare('SELECT turn_version, rounds FROM sessions WHERE session_id = ?').get(sessionId);
  assert.equal(s.turn_version, rows.length);
  return rows.length;
}

test('同一 request_id 重送：回傳相同結果，模型只呼叫一次', async () => {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  const id = rid();
  const a = await tab.answer(VAGUE, { id, version: 0 });
  const b = await tab.answer(VAGUE, { id, version: 0 });
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(b.json.replayed, true);
  assert.deepEqual(b.json.session.messages, a.json.session.messages);
  assert.equal(env.model.calls.length, 1);
  assertSingleTrack(env.db, tab.view.session_id);
});

test('已完成的 request_id 先重播，再判斷版本（即使 session 已前進）', async () => {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  const id = rid();
  await tab.answer(VAGUE, { id });
  await tab.answer(VAGUE);           // session 已前進到版本 2
  const replay = await tab.c.post(tab.url, { request_id: id, text: VAGUE, turn_version: 0 });
  assert.equal(replay.status, 200);
  assert.equal(replay.json.replayed, true);
  assert.equal(replay.json.session.turn_version, 1);
});

test('同一 request_id 換了內容 → 409', async () => {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  const id = rid();
  await tab.answer(VAGUE, { id });
  const r = await tab.c.post(tab.url, { request_id: id, text: '不同的內容', turn_version: 0 });
  assert.equal(r.json.error, 'request_id_reused');
});

test('舊分頁送出的舊答案：版本衝突，不會算進下一輪或遷移題', async () => {
  const env = await studentEnv();
  const t1 = await Tab.open(env);
  const t2 = new Tab(t1.c, { ...t1.view });       // 同一位學生的第二個分頁，停在版本 0
  assert.equal((await t1.answer(GOOD)).status, 200);  // 進入遷移題，版本 1
  assert.equal(t1.view.state, 'transfer');
  const stale = await t2.answer(VAGUE);           // 舊分頁以版本 0 送出
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'version_conflict');
  assert.equal(stale.json.turn_version, 1);
  assert.equal((await t2.refresh()).state, 'transfer');
  assert.equal(env.db.prepare('SELECT COUNT(*) n FROM grades').get().n, 0);
  assertSingleTrack(env.db, t1.view.session_id);
});

test('跨分頁同時送出：第二筆 busy；第一筆完成後第二筆以舊版本重送 → 版本衝突', async () => {
  const env = await studentEnv({}, { gated: true });
  const t1 = await Tab.open(env);
  const t2 = new Tab(t1.c, { ...t1.view });
  const p1 = t1.answer(VAGUE);
  await env.model.waitForCalls(1);
  const busy = await t2.answer('另一個分頁的答案');
  assert.equal(busy.status, 409);
  assert.equal(busy.json.error, 'busy');
  env.model.release();
  assert.equal((await p1).status, 200);
  const late = await t2.answer('另一個分頁的答案');
  assert.equal(late.json.error, 'version_conflict');
  assert.equal(assertSingleTrack(env.db, t1.view.session_id), 1);
});

test('同 ID 新舊 attempt：舊 attempt 過期被接手，舊結果晚回來一律丟棄', async () => {
  const env = await studentEnv({}, { gated: true });
  const tab = await Tab.open(env);
  const id = rid();
  const pOld = tab.answer(VAGUE, { id, version: 0 });
  await env.model.waitForCalls(1);
  const oldAttempt = env.db.prepare('SELECT current_attempt_id a FROM requests WHERE request_id = ?').get(id).a;
  env.db.prepare('UPDATE attempts SET expires_at = ? WHERE attempt_id = ?').run(Date.now() - 1, oldAttempt);
  const pNew = tab.answer(VAGUE, { id, version: 0 });       // 同一 request_id 接手 → 新 attempt
  await env.model.waitForCalls(2);
  const newAttempt = env.db.prepare('SELECT current_attempt_id a FROM requests WHERE request_id = ?').get(id).a;
  assert.notEqual(newAttempt, oldAttempt);
  env.model.release(1);                                       // 新 attempt 先完成
  const rNew = await pNew;
  assert.equal(rNew.status, 200);
  env.model.release(0);                                       // 舊 attempt 才回來
  const rOld = await pOld;
  assert.equal(rOld.status, 409);
  assert.equal(rOld.json.error, 'superseded');
  const statuses = Object.fromEntries(env.db.prepare('SELECT attempt_id, status FROM attempts').all().map(r => [r.attempt_id, r.status]));
  assert.equal(statuses[oldAttempt], 'expired');
  assert.equal(statuses[newAttempt], 'done');
  assert.equal(env.db.prepare('SELECT status FROM api_calls WHERE attempt_id = ?').get(oldAttempt).status, 'discarded');
  assert.equal(assertSingleTrack(env.db, tab.view.session_id), 1);
});

test('舊 attempt 先回來但已過期（尚未被接手）：丟棄並要求重送', async () => {
  const env = await studentEnv({}, { gated: true });
  const tab = await Tab.open(env);
  const id = rid();
  const p = tab.answer(VAGUE, { id });
  await env.model.waitForCalls(1);
  env.db.prepare("UPDATE attempts SET expires_at = ? WHERE status = 'pending'").run(Date.now() - 1);
  env.model.release();
  const r = await p;
  assert.equal(r.status, 409);
  assert.equal(r.json.error, 'attempt_expired');
  assert.equal(assertSingleTrack(env.db, tab.view.session_id), 0);
  env.model.gated = false;
  assert.equal((await tab.answer(VAGUE, { id, version: 0 })).status, 200);
});

test('模型失敗：不寫入回合，可用同一 request_id 重試（新 attempt）', async () => {
  const env = await studentEnv({}, { failTimes: 1 });
  const tab = await Tab.open(env);
  const id = rid();
  const a = await tab.answer(VAGUE, { id });
  assert.equal(a.status, 502);
  assert.equal(a.json.retry, true);
  const b = await tab.answer(VAGUE, { id });
  assert.equal(b.status, 200);
  const calls = env.db.prepare('SELECT status, usage_known FROM api_calls ORDER BY created_at').all();
  assert.deepEqual(calls.map(c => c.status), ['upstream', 'ok']);
  assert.equal(calls[0].usage_known, 0);
  assert.equal(env.db.prepare('SELECT COUNT(DISTINCT attempt_id) n FROM api_calls').get().n, 2);
  assertSingleTrack(env.db, tab.view.session_id);
});

test('模型逾時：回 504，用量記為未知（NULL），不記成 0', async () => {
  const env = await studentEnv({ modelTimeoutMs: 80 }, { hang: true });
  const tab = await Tab.open(env);
  const r = await tab.answer(VAGUE);
  assert.equal(r.status, 504);
  const call = env.db.prepare('SELECT usage_known, input_tokens, output_tokens, cost, status FROM api_calls').get();
  assert.deepEqual({ ...call }, { usage_known: 0, input_tokens: null, output_tokens: null, cost: null, status: 'timeout' });
  env.model.hang = false;
  assert.equal((await tab.answer(VAGUE)).status, 200);
});

test('提交後連線中斷：伺服器已寫入，客戶端以同一 request_id 重送得到同一結果', async () => {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  const id = rid();
  // 第一次請求的回應「沒送到」客戶端：直接丟掉
  await env.app.request(tab.url, { method: 'POST', headers: { cookie: tab.c.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ request_id: id, text: VAGUE, turn_version: 0 }) });
  const again = await tab.answer(VAGUE, { id, version: 0 });
  assert.equal(again.status, 200);
  assert.equal(again.json.replayed, true);
  assert.equal(env.model.calls.length, 1);
  assert.equal(assertSingleTrack(env.db, tab.view.session_id), 1);
});

test('真正關閉後重開同一 DB 檔：新實例取得租約、復原 pending；舊程序的結果無法寫入', async () => {
  const env = await studentEnv({}, { gated: true });
  const lease1 = acquireLease(env.db, 'student-api', { leaseMs: 30000 });
  const tab = await Tab.open(env);
  const id = rid();
  const pOld = tab.answer(VAGUE, { id, version: 0 });
  await env.model.waitForCalls(1);
  // 舊實例仍有心跳時，新實例不能啟動
  const probe = openTutorDb(env.cfg.tutorDbPath);
  assert.throws(() => acquireLease(probe, 'student-api', { leaseMs: 30000 }), LeaseHeldError);
  probe.close();
  // 舊實例當掉：連線真正關閉（之後心跳過期）
  env.db.close();
  const db2 = openTutorDb(env.cfg.tutorDbPath);
  const model2 = new FakeModel();
  const { app: app2, engine: engine2 } = await makeStudentApp(db2, env.cfg, model2);
  assert.throws(() => acquireLease(db2, 'student-api', { leaseMs: 30000 }), LeaseHeldError);
  const inst2 = acquireLease(db2, 'student-api', { leaseMs: 30000, now: Date.now() + 60000 });   // 舊心跳已過期
  assert.notEqual(inst2, lease1);
  assert.equal(engine2.recoverOnStartup(), 1);
  const c2 = client(app2); c2.cookie = tab.c.cookie;
  const r2 = await c2.post(tab.url, { request_id: id, text: VAGUE, turn_version: 0 });
  assert.equal(r2.status, 200);
  // 舊程序的模型呼叫此時才回來：它的連線已關，寫入失敗
  env.model.release();
  await assert.rejects(pOld.then(r => { if (r.status >= 500) throw new Error('old write failed'); return r; }));
  assert.equal(assertSingleTrack(db2, tab.view.session_id), 1);
  releaseLease(db2, 'student-api', inst2);
  db2.close();
});

test('重啟復原：殘留的 pending 標成 expired，學生可重送同一 request_id', async () => {
  const env = await studentEnv({}, { gated: true });
  const tab = await Tab.open(env);
  const id = rid();
  tab.answer(VAGUE, { id }).catch(() => {});
  await env.model.waitForCalls(1);
  env.model.gated = false;
  assert.equal((await tab.answer('別的', { version: 0 })).json.error, 'busy');
  assert.equal(env.engine.recoverOnStartup(), 1);
  assert.equal(env.db.prepare("SELECT status FROM attempts").get().status, 'expired');
  const ok = await tab.answer(VAGUE, { id, version: 0 });
  assert.equal(ok.status, 200);
  env.model.release();   // 舊的那一筆回來 → superseded
  assert.equal(assertSingleTrack(env.db, tab.view.session_id), 1);
});

test('租約世代：處理中被新實例接手租約，舊實例的預留與提交都被拒', async () => {
  const env = await studentEnv({}, { gated: true });
  const { instanceId } = env.engine.startup({ leaseMs: 30000 });
  const tab = await Tab.open(env);
  const p = tab.answer(VAGUE);
  await env.model.waitForCalls(1);
  // 另一個實例在舊租約過期後接手（同一交易內清理 pending）
  const other = acquireLease(env.db, 'student-api', { leaseMs: 30000, now: Date.now() + 60000 });
  assert.notEqual(other, instanceId);
  env.model.release();
  const r = await p;
  assert.equal(r.status, 503);
  assert.equal(r.json.error, 'lease_lost');
  assert.equal(assertSingleTrack(env.db, tab.view.session_id), 0);
  env.model.gated = false;
  const again = await tab.answer(VAGUE, { version: 0 });
  assert.equal(again.status, 503);
  assert.equal(again.json.error, 'lease_lost');
});

test('取得租約與啟動清理是同一交易：租約被占用時不清理別人的 pending', async () => {
  const env = await studentEnv({}, { gated: true });
  env.engine.startup({ leaseMs: 30000 });
  const tab = await Tab.open(env);
  tab.answer(VAGUE).catch(() => {});
  await env.model.waitForCalls(1);
  const second = new TutorEngine({ db: env.db, content: env.content, model: env.model, cfg: env.cfg });
  assert.throws(() => second.startup({ leaseMs: 30000 }), LeaseHeldError);
  assert.equal(env.db.prepare("SELECT COUNT(*) n FROM requests WHERE status = 'pending'").get().n, 1);
  env.model.release();
});

test('心跳遇到寫入競爭（SQLITE_BUSY）只回報 busy，不當成失去租約', async () => {
  const env = await studentEnv();
  const { instanceId } = env.engine.startup({ leaseMs: 30000 });
  const hbDb = openTutorDb(env.cfg.tutorDbPath);
  hbDb.exec('PRAGMA busy_timeout = 0');
  const holder = openTutorDb(env.cfg.tutorDbPath);
  holder.exec('BEGIN IMMEDIATE');
  assert.equal(heartbeat(hbDb, 'student-api', instanceId), 'busy');
  holder.exec('ROLLBACK');
  assert.equal(heartbeat(hbDb, 'student-api', instanceId), 'ok');
  acquireLease(env.db, 'student-api', { now: Date.now() + 60000 });
  assert.throws(() => heartbeat(hbDb, 'student-api', instanceId), LeaseLostError);
  hbDb.close(); holder.close();
});

test('舊版原型（7e3537d）建立的資料庫：啟動時明確報錯，不沿用', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'tutor.db');
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE sessions (session_id TEXT PRIMARY KEY, state TEXT); CREATE TABLE auth_sessions (token_hash TEXT)");
  old.close();
  assert.throws(() => openTutorDb(file), e => e instanceof SchemaMismatchError && /新的資料卷/.test(e.message));
});
