import test from 'node:test';
import assert from 'node:assert/strict';
import { studentEnv, loginStudent, rid } from './helpers.js';
import { TutorEngine } from '../src/core/engine.js';

const VAGUE = 'p 值就是兩組沒有差異的機率。';

async function begin(env) {
  const c = await loginStudent(env);
  const s = (await c.post('/api/sessions', { concept: 'p', mode: 'pre' })).json.session;
  return { c, s, url: `/api/sessions/${s.session_id}/answer` };
}

test('同一 request_id 重送：回傳相同結果，模型只呼叫一次', async () => {
  const env = await studentEnv();
  const { c, url } = await begin(env);
  const id = rid();
  const a = await c.post(url, { request_id: id, text: VAGUE });
  const b = await c.post(url, { request_id: id, text: VAGUE });
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(b.json.replayed, true);
  assert.deepEqual(b.json.session.messages, a.json.session.messages);
  assert.equal(env.model.calls.length, 1);
  assert.equal(env.db.prepare("SELECT COUNT(*) n FROM turns WHERE role = 'student'").get().n, 1);
});

test('同一 request_id 換了內容 → 409', async () => {
  const env = await studentEnv();
  const { c, url } = await begin(env);
  const id = rid();
  await c.post(url, { request_id: id, text: VAGUE });
  const r = await c.post(url, { request_id: id, text: '不同的內容' });
  assert.equal(r.status, 409);
  assert.equal(r.json.error, 'request_id_reused');
});

test('同一 session 同時只允許一筆待完成請求', async () => {
  const env = await studentEnv({}, { delayMs: 150 });
  const { c, url } = await begin(env);
  const id1 = rid();
  const p1 = c.post(url, { request_id: id1, text: VAGUE });
  await new Promise(r => setTimeout(r, 20));
  const second = await c.post(url, { request_id: rid(), text: VAGUE });
  assert.equal(second.status, 409);
  assert.equal(second.json.error, 'busy');
  assert.equal(second.json.pending_request_id, id1);
  // 同一 id 在處理中重送 → 202 pending
  const again = await c.post(url, { request_id: id1, text: VAGUE });
  assert.equal(again.status, 202);
  const first = await p1;
  assert.equal(first.status, 200);
  assert.equal(first.json.session.rounds, 1);
  assert.equal(env.model.calls.length, 1);
});

test('模型失敗：不寫入回合，可用同一 request_id 重試', async () => {
  const env = await studentEnv({}, { failTimes: 1 });
  const { c, url } = await begin(env);
  const id = rid();
  const a = await c.post(url, { request_id: id, text: VAGUE });
  assert.equal(a.status, 502);
  assert.equal(a.json.retry, true);
  assert.equal(env.db.prepare("SELECT COUNT(*) n FROM turns WHERE role = 'student'").get().n, 0);
  const b = await c.post(url, { request_id: id, text: VAGUE });
  assert.equal(b.status, 200);
  assert.equal(b.json.session.rounds, 1);
  const calls = env.db.prepare('SELECT status FROM api_calls ORDER BY created_at').all().map(r => r.status);
  assert.deepEqual(calls, ['upstream', 'ok']);
});

test('模型逾時：回 504，pending 釋放，可重送', async () => {
  const env = await studentEnv({ modelTimeoutMs: 80 }, { hang: true });
  const { c, url } = await begin(env);
  const r = await c.post(url, { request_id: rid(), text: VAGUE });
  assert.equal(r.status, 504);
  assert.equal(r.json.error, 'timeout');
  env.model.hang = false;
  const ok = await c.post(url, { request_id: rid(), text: VAGUE });
  assert.equal(ok.status, 200);
});

test('pending 過期（例如程序卡住）後可由新請求接手；舊請求回來時被丟棄', async () => {
  const env = await studentEnv({ modelTimeoutMs: 1000, pendingGraceMs: 0 }, { delayMs: 300 });
  const { c, s, url } = await begin(env);
  const id1 = rid();
  const p1 = c.post(url, { request_id: id1, text: VAGUE });
  await new Promise(r => setTimeout(r, 30));
  // 模擬：pending 已過期
  env.db.prepare('UPDATE requests SET expires_at = ? WHERE request_id = ?').run(Date.now() - 1, id1);
  env.model.delayMs = 0;
  const r2 = await c.post(url, { request_id: rid(), text: VAGUE });
  assert.equal(r2.status, 200);
  const r1 = await p1;
  assert.equal(r1.status, 409);
  assert.equal(r1.json.error, 'superseded');
  assert.equal(env.db.prepare('SELECT rounds FROM sessions WHERE session_id = ?').get(s.session_id).rounds, 1);
  assert.equal(env.db.prepare("SELECT status FROM api_calls WHERE request_id = ?").get(id1).status, 'discarded');
});

test('重啟復原：殘留的 pending 標成 expired，學生可重送同一 request_id', async () => {
  const env = await studentEnv();
  const { c, s, url } = await begin(env);
  const id = rid();
  const studentId = env.db.prepare('SELECT student_id FROM sessions').get().student_id;
  // 模擬：預留後程序當掉（沒有寫入）
  env.db.prepare(`INSERT INTO requests(request_id, session_id, student_id, input_hash, status, created_at, expires_at)
    VALUES (?,?,?,?, 'pending', ?, ?)`).run(id, s.session_id, studentId, 'x', Date.now(), Date.now() + 3600_000);
  assert.equal((await c.post(url, { request_id: rid(), text: VAGUE })).json.error, 'busy');
  const fresh = new TutorEngine({ db: env.db, content: env.content, model: env.model, cfg: env.cfg });
  assert.equal(fresh.recoverOnStartup(), 1);
  const ok = await c.post(url, { request_id: rid(), text: VAGUE });
  assert.equal(ok.status, 200);
});
