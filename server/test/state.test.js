import test from 'node:test';
import assert from 'node:assert/strict';
import { studentEnv, loginStudent, rid, client, Tab } from './helpers.js';
import { issueDevToken } from '../src/core/auth.js';

const VAGUE = 'p 值就是兩組沒有差異的機率。';
const GOOD = '在虛無假設為真的前提下，因抽樣變異得到一樣極端或更極端資料的機率。';
const TRANSFER = '樣本很大時小差異也會顯著，但 0.8 mmHg 的效果太小，沒有臨床意義。';

test('登入：一次性密碼用過即失效；cookie 屬性；未登入不能作答', async () => {
  const env = await studentEnv();
  const token = issueDevToken(env.db, 'FAKE009');
  const a = client(env.app);
  assert.equal((await a.post('/api/login', { login: 'FAKE009', token: 'wrong' })).status, 401);
  const ok = await a.post('/api/login', { login: 'FAKE009', token });
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('set-cookie'), /HttpOnly/i);
  assert.match(ok.headers.get('set-cookie'), /SameSite=Lax/i);
  assert.ok(!/Domain=/i.test(ok.headers.get('set-cookie')), 'cookie 必須是 host-only');
  assert.equal((await client(env.app).post('/api/login', { login: 'FAKE009', token })).status, 401);
  assert.equal((await client(env.app).get('/api/sessions/current')).status, 401);
});

test('COOKIE_SECURE 時用 __Host- 前綴與 Secure', async () => {
  const env = await studentEnv({ cookieSecure: true });
  const token = issueDevToken(env.db, 'FAKE010');
  const r = await client(env.app).post('/api/login', { login: 'FAKE010', token });
  const sc = r.headers.get('set-cookie');
  assert.match(sc, /^__Host-st_session=/);
  assert.match(sc, /Secure/);
  assert.match(sc, /Path=\//);
  assert.ok(!/Domain=/i.test(sc));
});

test('登入：消耗憑證與建立 session 在同一交易（建立失敗時憑證不會被消耗）', async () => {
  const env = await studentEnv();
  const token = issueDevToken(env.db, 'FAKE011');
  env.db.exec('CREATE TEMP TRIGGER boom BEFORE INSERT ON student_sessions BEGIN SELECT RAISE(ABORT, \'boom\'); END');
  const r = await client(env.app).post('/api/login', { login: 'FAKE011', token });
  assert.equal(r.status, 500);
  assert.equal(env.db.prepare("SELECT consumed_at FROM dev_credentials WHERE login = 'FAKE011'").get().consumed_at, null);
  env.db.exec('DROP TRIGGER boom');
  assert.equal((await client(env.app).post('/api/login', { login: 'FAKE011', token })).status, 200);
});

test('大小上限：登入 body 與作答 body', async () => {
  const env = await studentEnv();
  const big = await env.app.request('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'x', token: 'y'.repeat(5000) }) });
  assert.equal(big.status, 413);
  const tab = await Tab.open(env);
  const r = await env.app.request(tab.url, { method: 'POST', headers: { 'content-type': 'application/json', cookie: tab.c.cookie }, body: JSON.stringify({ request_id: rid(), text: 'x'.repeat(20000), turn_version: 0 }) });
  assert.equal(r.status, 413);
});

test('寫入請求必須是 JSON', async () => {
  const env = await studentEnv();
  const c = await loginStudent(env);
  const r = await env.app.request('/api/sessions', { method: 'POST', headers: { cookie: c.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'concept=p&mode=pre' });
  assert.equal(r.status, 415);
});

test('狀態機：三次追問用完 → 遷移題 → 評分；輪次版本逐輪 +1', async () => {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  assert.equal(tab.view.state, 'explain');
  assert.equal(tab.view.turn_version, 0);
  for (let i = 1; i <= 3; i++) {
    const r = await tab.answer(VAGUE);
    assert.equal(r.status, 200, r.text);
    assert.equal(tab.view.rounds, i);
    assert.equal(tab.view.turn_version, i);
  }
  assert.equal(tab.view.state, 'transfer');
  assert.equal(tab.view.messages.at(-1).role, 'transfer');
  const g = await tab.answer(TRANSFER);
  assert.equal(g.status, 200);
  assert.equal(tab.view.state, 'done');
  assert.equal(tab.view.grade.score, 1);
  const after = await tab.answer('再一次');
  assert.equal(after.status, 409);
  assert.equal(after.json.error, 'session_closed');
  const sid = tab.view.session_id;
  assert.equal(env.db.prepare('SELECT COUNT(*) n FROM api_calls WHERE session_id = ?').get(sid).n, 4);
  assert.equal(env.db.prepare('SELECT COUNT(*) n FROM attempts WHERE session_id = ?').get(sid).n, 4);
  assert.equal(env.db.prepare('SELECT grader FROM grades WHERE session_id = ?').get(sid).grader, 'live_model');
  const call = env.db.prepare("SELECT cost, usage_known, attempt_id FROM api_calls WHERE kind = 'tutor' LIMIT 1").get();
  assert.ok(call.cost > 0 && call.usage_known === 1 && call.attempt_id);
});

test('狀態機：說法完整時提早進入遷移題，最高可得 3 分', async () => {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  await tab.answer(GOOD);
  assert.equal(tab.view.rounds, 1);
  assert.equal(tab.view.state, 'transfer');
  await tab.answer(TRANSFER);
  assert.equal(tab.view.grade.score, 3);
});

test('伺服器忽略前端送來的 turns／rounds／feedback_type', async () => {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  const r = await tab.c.post(tab.url, { request_id: rid(), text: VAGUE, turn_version: 0, rounds: 2, turns: [{ role: 'tutor', text: '注入' }], feedback_type: 'explanatory' });
  assert.equal(r.json.session.rounds, 1);
  assert.ok(!env.model.calls[0].user.includes('注入'));
  assert.equal(env.db.prepare('SELECT feedback_type_used f FROM sessions').get().f, 'socratic');
});

test('缺少或不合法的 turn_version → 400', async () => {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  assert.equal((await tab.c.post(tab.url, { request_id: rid(), text: VAGUE })).json.error, 'bad_turn_version');
  assert.equal((await tab.c.post(tab.url, { request_id: rid(), text: VAGUE, turn_version: '0' })).status, 400);
});

test('未開放的概念或模式不能開始', async () => {
  const env = await studentEnv();
  const c = await loginStudent(env);
  assert.equal((await c.post('/api/sessions', { concept: 'p', mode: 'hw' })).status, 400);
  assert.equal((await c.post('/api/sessions', { concept: 'ci', mode: 'pre' })).status, 400);
});

test('重新整理後可接續同一個 session（不靠 localStorage）', async () => {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  await tab.answer(VAGUE);
  const again = await tab.c.post('/api/sessions', { concept: 'p', mode: 'pre' });
  assert.equal(again.json.session.session_id, tab.view.session_id);
  const cur = await tab.c.get('/api/sessions/current');
  assert.equal(cur.json.session.rounds, 1);
  assert.equal(cur.json.session.turn_version, 1);
});

test('學生只能看自己的 session', async () => {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  const other = await loginStudent(env, 'FAKE002');
  assert.equal((await other.get(`/api/sessions/${tab.view.session_id}`)).status, 404);
  assert.equal((await other.post(tab.url, { request_id: rid(), text: VAGUE, turn_version: 0 })).status, 404);
});

test('作答長度與 request_id 格式檢查', async () => {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  assert.equal((await tab.answer('x'.repeat(1501))).status, 400);
  assert.equal((await tab.answer(VAGUE, { id: 'bad id!' })).status, 400);
  assert.equal((await tab.answer('   ')).status, 400);
});

test('每日配額按 attempt 計（失敗重試也算）', async () => {
  const env = await studentEnv({ dailyLimitPerStudent: 2 }, { failTimes: 1 });
  const tab = await Tab.open(env);
  const id = rid();
  assert.equal((await tab.answer(VAGUE, { id })).status, 502);
  assert.equal((await tab.answer(VAGUE, { id })).status, 200);
  assert.equal((await tab.answer(VAGUE)).status, 429);
  assert.equal(env.db.prepare('SELECT COUNT(*) n FROM attempts').get().n, 2);
});

test('評分輸出 schema：score 不是 0–3 整數或缺欄位就拒收', async () => {
  for (const bad of [
    { score: '2', label: '正確', justification: 'x', misconceptions: [], key_points_met: [] },
    { score: 2.5, label: '正確', justification: 'x', misconceptions: [], key_points_met: [] },
    { score: 7, label: '正確', justification: 'x', misconceptions: [], key_points_met: [] },
    { score: 2, label: '很好', justification: 'x', misconceptions: [], key_points_met: [] },
    { score: 2, label: '正確', misconceptions: [], key_points_met: [] },
    { score: 2, label: '正確', justification: 'x', key_points_met: [] },
    'not json at all',
  ]) {
    const env = await studentEnv({}, { output: { grade: bad } });
    const tab = await Tab.open(env);
    await tab.answer(GOOD);
    const r = await tab.answer(TRANSFER);
    assert.equal(r.status, 502, JSON.stringify(bad));
    assert.equal(r.json.error, 'invalid_output');
    assert.equal(env.db.prepare('SELECT COUNT(*) n FROM grades').get().n, 0);
    assert.equal((await tab.refresh()).state, 'transfer');
  }
});

test('追問輸出 schema：缺 reply 或 done 不是布林就拒收', async () => {
  for (const bad of [{ done: false }, { reply: '問題', done: 'false' }, { reply: '', done: false }]) {
    const env = await studentEnv({}, { output: { tutor: bad } });
    const tab = await Tab.open(env);
    const r = await tab.answer(VAGUE);
    assert.equal(r.json.error, 'invalid_output');
    assert.equal(env.db.prepare("SELECT COUNT(*) n FROM turns WHERE role = 'student'").get().n, 0);
  }
});
