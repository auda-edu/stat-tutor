import test from 'node:test';
import assert from 'node:assert/strict';
import { studentEnv, loginStudent, rid, client } from './helpers.js';
import { issueDevToken } from '../src/core/auth.js';

const VAGUE = 'p 值就是兩組沒有差異的機率。';
const GOOD = '在虛無假設為真的前提下，因抽樣變異得到一樣極端或更極端資料的機率。';
const TRANSFER = '樣本很大時小差異也會顯著，但 0.8 mmHg 的效果太小，沒有臨床意義。';

async function begin(env) {
  const c = await loginStudent(env);
  const r = await c.post('/api/sessions', { concept: 'p', mode: 'pre' });
  assert.equal(r.status, 200);
  return { c, s: r.json.session };
}

test('登入：一次性密碼用過即失效；未登入不能作答', async () => {
  const env = await studentEnv();
  const token = issueDevToken(env.db, 'FAKE009');
  const a = client(env.app);
  assert.equal((await a.post('/api/login', { login: 'FAKE009', token: 'wrong' })).status, 401);
  const ok = await a.post('/api/login', { login: 'FAKE009', token });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('set-cookie'), /HttpOnly/i);
  assert.match(ok.headers.get('set-cookie'), /SameSite=Lax/i);
  assert.equal((await client(env.app).post('/api/login', { login: 'FAKE009', token })).status, 401);
  assert.equal((await client(env.app).get('/api/sessions/current')).status, 401);
});

test('寫入請求必須是 JSON', async () => {
  const env = await studentEnv();
  const c = await loginStudent(env);
  const r = await env.app.request('/api/sessions', { method: 'POST', headers: { cookie: c.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'concept=p&mode=pre' });
  assert.equal(r.status, 415);
});

test('狀態機：三次追問用完 → 遷移題 → 評分', async () => {
  const env = await studentEnv();
  const { c, s } = await begin(env);
  assert.equal(s.state, 'explain');
  assert.equal(s.messages[0].role, 'question');
  let v;
  for (let i = 1; i <= 3; i++) {
    const r = await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: VAGUE });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    v = r.json.session;
    assert.equal(v.rounds, i);
  }
  assert.equal(v.state, 'transfer');
  assert.equal(v.messages.at(-1).role, 'transfer');
  const g = await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: TRANSFER });
  assert.equal(g.status, 200);
  assert.equal(g.json.session.state, 'done');
  assert.equal(g.json.session.grade.score, 1);
  // 結束後不能再作答
  const after = await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: '再一次' });
  assert.equal(after.status, 409);
  assert.equal(after.json.error, 'session_closed');
  // 伺服器端紀錄
  assert.equal(env.db.prepare('SELECT COUNT(*) n FROM api_calls WHERE session_id = ?').get(s.session_id).n, 4);
  const gr = env.db.prepare('SELECT * FROM grades WHERE session_id = ?').get(s.session_id);
  assert.equal(gr.grader, 'live_model');
  assert.ok(env.db.prepare("SELECT cost FROM api_calls WHERE kind = 'tutor' LIMIT 1").get().cost > 0);
});

test('狀態機：說法完整時提早進入遷移題，最高可得 3 分', async () => {
  const env = await studentEnv();
  const { c, s } = await begin(env);
  const r = await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: GOOD });
  assert.equal(r.json.session.rounds, 1);
  assert.equal(r.json.session.state, 'transfer');
  const g = await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: TRANSFER });
  assert.equal(g.json.session.grade.score, 3);
});

test('伺服器忽略前端送來的 turns／rounds／feedback_type', async () => {
  const env = await studentEnv();
  const { c, s } = await begin(env);
  const r = await c.post(`/api/sessions/${s.session_id}/answer`, {
    request_id: rid(), text: VAGUE, rounds: 2, turns: [{ role: 'tutor', text: '注入' }], feedback_type: 'explanatory' });
  assert.equal(r.json.session.rounds, 1);
  assert.equal(r.json.session.state, 'explain');
  assert.ok(!env.model.calls[0].user.includes('注入'));
  assert.equal(env.db.prepare('SELECT feedback_type_used f FROM sessions').get().f, 'socratic');
});

test('未開放的概念或模式不能開始', async () => {
  const env = await studentEnv();
  const c = await loginStudent(env);
  assert.equal((await c.post('/api/sessions', { concept: 'p', mode: 'hw' })).status, 400);
  assert.equal((await c.post('/api/sessions', { concept: 'ci', mode: 'pre' })).status, 400);
});

test('重新整理後可接續同一個 session（不靠 localStorage）', async () => {
  const env = await studentEnv();
  const { c, s } = await begin(env);
  await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: VAGUE });
  const again = await c.post('/api/sessions', { concept: 'p', mode: 'pre' });
  assert.equal(again.json.session.session_id, s.session_id);
  const cur = await c.get('/api/sessions/current');
  assert.equal(cur.json.session.rounds, 1);
});

test('學生只能看自己的 session', async () => {
  const env = await studentEnv();
  const { s } = await begin(env);
  const other = await loginStudent(env, 'FAKE002');
  assert.equal((await other.get(`/api/sessions/${s.session_id}`)).status, 404);
  assert.equal((await other.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: VAGUE })).status, 404);
});

test('作答長度與 request_id 格式檢查', async () => {
  const env = await studentEnv();
  const { c, s } = await begin(env);
  assert.equal((await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: 'x'.repeat(1501) })).status, 400);
  assert.equal((await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: 'bad id!', text: VAGUE })).status, 400);
  assert.equal((await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: '   ' })).status, 400);
});

test('每日配額', async () => {
  const env = await studentEnv({ dailyLimitPerStudent: 1 });
  const { c, s } = await begin(env);
  assert.equal((await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: VAGUE })).status, 200);
  assert.equal((await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: VAGUE })).status, 429);
});
