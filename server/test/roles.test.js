// 每個資料出口 × 角色（未登入、student cookie、teacher、ra）× 解鎖前後
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { studentEnv, loginStudent, client, rid } from './helpers.js';
import { openResearchDb } from '../src/db/research.js';
import { createAdminApp } from '../src/admin/app.js';
import { hashPassword, uuid, iso } from '../src/core/util.js';
import { fakeRoster } from '../scripts/gen-roster.js';

async function setup({ researchEnabled = true } = {}) {
  const env = await studentEnv();
  // 合成資料：兩位學生完成作答（FAKE001 同意、FAKE009 拒絕）
  for (const login of ['FAKE001', 'FAKE009']) {
    const c = await loginStudent(env, login);
    const s = (await c.post('/api/sessions', { concept: 'p', mode: 'pre' })).json.session;
    await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: '在虛無假設為真時得到一樣極端或更極端資料的機率' });
    await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: '效果太小，沒有臨床意義' });
  }
  const rdb = openResearchDb(path.join(env.dir, 'research', 'research.db'));
  const cfg = { ...env.cfg, role: 'admin', researchEnabled };
  for (const [u, r] of [['t1', 'teacher'], ['ra1', 'ra']]) {
    env.db.prepare('INSERT INTO staff(staff_id, username, role, password_hash, created_at) VALUES (?,?,?,?,?)').run(uuid(), u, r, hashPassword('pw-' + u), iso());
  }
  const { app } = createAdminApp({ db: env.db, rdb, cfg, offered: [{ concept: 'p', mode: 'pre' }] });
  const as = async who => {
    const c = client(app);
    if (who === 'teacher' || who === 'ra') {
      const u = who === 'teacher' ? 't1' : 'ra1';
      assert.equal((await c.post('/admin/api/login', { username: u, password: 'pw-' + u })).status, 200);
    }
    return c;
  };
  const ra = await as('ra');
  const people = fakeRoster(10);
  await ra.post('/admin/api/codes', { records: people.map(p => ({ student_number: p.student_number, research_code: p.research_code })) });
  await ra.post('/admin/api/consent', { records: people.map(p => ({ student_number: p.student_number, status: p.consent })) });
  return { env, rdb, app, as };
}

// 期望：[解鎖前, 解鎖後] 的狀態碼
const EXITS = [
  { name: 'progress', m: 'GET', u: '/admin/api/progress', anon: 401, teacher: [200, 200], ra: [200, 200] },
  { name: 'unlock status', m: 'GET', u: '/admin/api/unlock', anon: 401, teacher: [200, 200], ra: [200, 200] },
  { name: 'consent view', m: 'GET', u: '/admin/api/consent', anon: 401, teacher: [403, 403], ra: [200, 200] },
  { name: 'consent import', m: 'POST', u: '/admin/api/consent', b: { records: [] }, anon: 401, teacher: [403, 403], ra: [200, 200] },
  { name: 'codes import', m: 'POST', u: '/admin/api/codes', b: { records: [] }, anon: 401, teacher: [403, 403], ra: [200, 200] },
  { name: 'codes summary', m: 'GET', u: '/admin/api/codes/summary', anon: 401, teacher: [403, 403], ra: [200, 200] },
  { name: 'export', m: 'GET', u: '/admin/api/export', anon: 401, teacher: [403, 200], ra: [403, 200] },
  { name: 'audit', m: 'GET', u: '/admin/api/audit', anon: 401, teacher: [403, 403], ra: [200, 200] },
  { name: 'unlock action', m: 'POST', u: '/admin/api/unlock', b: { evidence: '測試用：成績已送出' }, anon: 401, teacher: [403, 403], ra: [200, 200] },
];

test('資料出口 × 角色 × 解鎖前後', async () => {
  const { as, rdb, env } = await setup();
  const callers = { anon: await as('anon'), teacher: await as('teacher'), ra: await as('ra') };
  for (const phase of [0, 1]) {
    for (const e of EXITS) {
      // 解鎖動作本身留到最後由 ra 做
      for (const who of ['anon', 'teacher', 'ra']) {
        if (e.name === 'unlock action' && who === 'ra' && phase === 0) continue;
        const c = callers[who];
        const r = e.m === 'GET' ? await c.get(e.u) : await c.post(e.u, e.b);
        const want = who === 'anon' ? e.anon : e[who][phase];
        assert.equal(r.status, want, `${e.name} / ${who} / ${phase ? '解鎖後' : '解鎖前'} → ${r.status} ${r.text}`);
      }
    }
    if (phase === 0) {
      const u = await callers.ra.post('/admin/api/unlock', { evidence: '成績系統送出時間 2027-01-20 10:00（截圖編號 X1）' });
      assert.equal(u.status, 200);
      const ev = rdb.prepare('SELECT actor, evidence, at FROM unlock_events').get();
      assert.equal(ev.actor, 'ra1');
      assert.match(ev.evidence, /成績系統/);
      assert.ok(ev.at);
    }
  }
  assert.ok(env.db.prepare("SELECT 1 FROM audit_log WHERE action = 'unlock' AND actor = 'ra1'").get());
});

test('學生 cookie 不能用在 admin；admin cookie 不能用在學生 API', async () => {
  const { env, as, app } = await setup();
  const stu = await loginStudent(env, 'FAKE003');
  const r = await app.request('/admin/api/progress', { headers: { cookie: stu.cookie.replace('st_session', 'st_admin') } });
  assert.equal(r.status, 401);
  const ra = await as('ra');
  const r2 = await env.app.request('/api/sessions/current', { headers: { cookie: ra.cookie.replace('st_admin', 'st_session') } });
  assert.equal(r2.status, 401);
});

test('解鎖前 progress 只給全班彙總；不含個人或逐字稿欄位', async () => {
  const { as } = await setup();
  const t = await as('teacher');
  const r = await t.get('/admin/api/progress');
  assert.deepEqual(Object.keys(r.json).sort(), ['items', 'students_logged_in']);
  assert.equal(r.json.items[0].completed_students, 2);
  assert.ok(!r.text.includes('FAKE') && !/text|turn|consent|code/i.test(r.text));
});

test('解鎖後匯出：只有已同意者，以研究代碼呈現，不含學號與內部 id', async () => {
  const { as } = await setup();
  const ra = await as('ra');
  await ra.post('/admin/api/unlock', { evidence: '成績已送出（測試）' });
  for (const who of ['teacher', 'ra']) {
    const r = await (await as(who)).get('/admin/api/export');
    assert.equal(r.status, 200);
    const codes = r.json.sessions.map(s => s.research_code);
    assert.deepEqual([...new Set(codes)], ['R001']); // FAKE009 拒絕
    assert.ok(!r.text.includes('FAKE'));
    assert.ok(!/student_id|session_id|portal_sub_hash/.test(r.text));
    assert.ok(r.json.sessions[0].turns.length >= 4);
  }
});

test('研究匯出預設關閉（RESEARCH_ENABLED 未開時，解鎖後仍不能匯出）', async () => {
  const { as } = await setup({ researchEnabled: false });
  const ra = await as('ra');
  await ra.post('/admin/api/unlock', { evidence: '成績已送出（測試）' });
  const r = await ra.get('/admin/api/export');
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'research_disabled');
});

test('解鎖需要證據文字', async () => {
  const { as } = await setup();
  const r = await (await as('ra')).post('/admin/api/unlock', { evidence: '' });
  assert.equal(r.status, 400);
});
