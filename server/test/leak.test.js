// 學生端 API 的回應中不能出現標準答案、核心要素、迷思清單、評分提示；
// 外送模型的內容只有教材、題目、作答文字（已遮蔽）；營運日誌不寫作答原文，只記路由樣板。
import test from 'node:test';
import assert from 'node:assert/strict';
import { studentEnv, loginStudent, rid, LOGS, Tab } from './helpers.js';
import { AnthropicModel } from '../src/core/model.js';

const PII = '我的學號 110201001，信箱 someone@cc.ncu.edu.tw。p 值就是兩組沒有差異的機率。';

function forbiddenStrings(content) {
  const c = content.C.p;
  return [c.answer, ...c.keys, ...c.mis.map(m => m[1]), ...c.mis.map(m => `"${m[0]}"`),
    ...content.RUBRIC.map(r => r.d), '標準答案', '核心要素', '常見迷思', 'misconceptions', 'key_points', 'understanding', 'prompt_version', 'attempt'];
}

test('學生端所有回應都不含標準答案、迷思清單、評分提示', async () => {
  const env = await studentEnv();
  const c = await loginStudent(env);
  const bodies = [];
  const keep = r => { bodies.push(r.text); return r; };
  keep(await c.get('/api/me'));
  const tab = new Tab(c, keep(await c.post('/api/sessions', { concept: 'p', mode: 'pre' })).json.session);
  for (let i = 0; i < 3; i++) keep(await tab.answer('p 值就是兩組沒有差異的機率。'));
  const id = rid();
  const v = tab.view.turn_version;
  keep(await tab.answer('效果太小沒有臨床意義。', { id, version: v }));
  keep(await tab.answer('效果太小沒有臨床意義。', { id, version: v }));   // 重取
  keep(await c.get(`/api/sessions/${tab.view.session_id}`));
  keep(await c.get('/api/sessions/current'));
  const all = bodies.join('\n');
  for (const f of forbiddenStrings(env.content)) assert.ok(!all.includes(f), `學生端回應出現了：${f}`);
  assert.ok(!bodies[1].includes('遷移題'));
});

test('遷移題在 explain 階段不會出現在題目或訊息中', async () => {
  const env = await studentEnv();
  const c = await loginStudent(env);
  const r = await c.post('/api/sessions', { concept: 'p', mode: 'pre' });
  assert.ok(!r.text.includes(env.content.C.p.transfer));
});

test('送模型前遮蔽學號與 email；不送學生身分', async () => {
  const env = await studentEnv();
  const c = await loginStudent(env, 'FAKE777');
  const tab = new Tab(c, (await c.post('/api/sessions', { concept: 'p', mode: 'pre' })).json.session);
  await tab.answer(PII);
  const sent = JSON.stringify(env.model.calls);
  assert.ok(!sent.includes('110201001'));
  assert.ok(!sent.includes('someone@cc.ncu.edu.tw'));
  assert.ok(sent.includes('[學號]') && sent.includes('[email]'));
  const studentId = env.db.prepare('SELECT student_id FROM sessions').get().student_id;
  const subHash = env.db.prepare('SELECT portal_sub_hash h FROM students').get().h;
  for (const x of ['FAKE777', studentId, subHash, tab.view.session_id]) assert.ok(!sent.includes(x), `外送內容含識別資訊 ${x}`);
  const stored = env.db.prepare("SELECT text FROM turns WHERE role = 'student'").get().text;
  assert.ok(!stored.includes('110201001') && stored.includes('[學號]'));
});

test('Anthropic 請求本體只有 model、max_tokens、system、messages（無 metadata）', async () => {
  let captured;
  const m = new AnthropicModel({ apiKey: 'sk-test', model: 'claude-sonnet-5-5', fetchImpl: async (url, init) => {
    captured = { url, init };
    return new Response(JSON.stringify({ model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '{"reply":"x","done":false}' }], usage: { input_tokens: 10, output_tokens: 5 } }), { status: 200 });
  } });
  const r = await m.complete({ kind: 'tutor', system: 'S', user: 'U' });
  const body = JSON.parse(captured.init.body);
  assert.deepEqual(Object.keys(body).sort(), ['max_tokens', 'messages', 'model', 'system']);
  assert.deepEqual(body.messages, [{ role: 'user', content: 'U' }]);
  assert.equal(r.usage.input_tokens, 10);
});

test('營運日誌不含作答原文、模型回覆、實際路徑或 id；只記路由樣板', async () => {
  LOGS.length = 0;
  const env = await studentEnv();
  const c = await loginStudent(env);
  const tab = new Tab(c, (await c.post('/api/sessions', { concept: 'p', mode: 'pre' })).json.session);
  await tab.answer('獨特作答字串ZQX：p 值就是兩組沒有差異的機率');
  await c.get('/api/no-such-path-SECRET123');
  await c.get(`/api/sessions/${tab.view.session_id}`);
  const logs = LOGS.join('\n');
  assert.ok(!logs.includes('獨特作答字串ZQX'));
  assert.ok(!logs.includes('假模型'));
  assert.ok(!logs.includes(tab.view.session_id));
  assert.ok(!logs.includes('SECRET123'));
  assert.ok(logs.includes('"route":"/api/sessions/:id/answer"'));
  assert.ok(logs.includes('"route":"/api/sessions/:id"'));
  assert.ok(logs.includes('"evt":"model"') && logs.includes('input_tokens'));
});
