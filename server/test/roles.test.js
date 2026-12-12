// 每個資料出口 × 角色（未登入、teacher、ra）× 解鎖前後；管理身分隔離
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { studentEnv, loginStudent, client, Tab, openDb } from './helpers.js';
import { openResearchDb } from '../src/db/research.js';
import { openAdminDb } from '../src/db/admin.js';
import { createAdminApp, UNLOCK_NOTICE } from '../src/admin/app.js';
import { upsertStaff, disableStaff } from '../src/admin/staff.js';
import { fakeRoster } from '../scripts/gen-roster.js';

async function setup({ researchEnabled = true } = {}) {
  const env = await studentEnv();
  for (const login of ['FAKE001', 'FAKE009']) {   // FAKE001 同意、FAKE009 拒絕
    const tab = await Tab.open(env, login);
    await tab.answer('在虛無假設為真時得到一樣極端或更極端資料的機率');
    await tab.answer('效果太小，沒有臨床意義');
  }
  const rdb = openResearchDb(path.join(env.dir, 'research', 'research.db'));
  const adb = openAdminDb(path.join(env.dir, 'admin', 'admin.db'));
  const tro = openDb(env.cfg.tutorDbPath, { readOnly: true });
  const cfg = { ...env.cfg, role: 'admin', researchEnabled };
  upsertStaff(adb, 't1', 'teacher', 'pw-t1-0123456789');
  upsertStaff(adb, 'ra1', 'ra', 'pw-ra1-0123456789');
  const { app } = createAdminApp({ adb, rdb, getTutorDb: () => tro, cfg, offered: [{ concept: 'p', mode: 'pre' }] });
  const as = async who => {
    const c = client(app);
    if (who === 'teacher' || who === 'ra') {
      const u = who === 'teacher' ? 't1' : 'ra1';
      assert.equal((await c.post('/admin/api/login', { username: u, password: `pw-${u}-0123456789` })).status, 200);
    }
    return c;
  };
  const ra = await as('ra');
  const people = fakeRoster(10);
  await ra.post('/admin/api/codes', { records: people.map(p => ({ student_number: p.student_number, research_code: p.research_code })) });
  await ra.post('/admin/api/consent', { records: people.map(p => ({ student_number: p.student_number, status: p.consent })) });
  return { env, rdb, adb, app, as };
}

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
  const { as, adb } = await setup();
  const callers = { anon: await as('anon'), teacher: await as('teacher'), ra: await as('ra') };
  for (const phase of [0, 1]) {
    for (const e of EXITS) {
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
      assert.equal(u.json.notice, UNLOCK_NOTICE);
      const ev = adb.prepare('SELECT actor, evidence, at FROM unlock_events').get();
      assert.equal(ev.actor, 'ra1');
      assert.match(ev.evidence, /成績系統/);
      const au = adb.prepare("SELECT at FROM audit_log WHERE action = 'unlock' AND actor = 'ra1'").get();
      assert.equal(au.at, ev.at);
    }
  }
});

test('解鎖事件與稽核同一交易：稽核寫不進去時解鎖也不成立', async () => {
  const { as, adb } = await setup();
  adb.exec("CREATE TEMP TRIGGER no_audit BEFORE INSERT ON audit_log WHEN NEW.action = 'unlock' BEGIN SELECT RAISE(ABORT, 'x'); END");
  const r = await (await as('ra')).post('/admin/api/unlock', { evidence: '成績已送出（測試）' });
  assert.equal(r.status, 500);
  assert.equal(adb.prepare('SELECT COUNT(*) n FROM unlock_events').get().n, 0);
});

test('管理介面與 API 標示：解鎖依研究助理人工確認', async () => {
  const { as } = await setup();
  const me = await (await as('teacher')).get('/admin/api/me');
  assert.equal(me.json.unlock_notice, UNLOCK_NOTICE);
  const fs = await import('node:fs');
  const html = fs.readFileSync(new URL('../public-admin/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes(UNLOCK_NOTICE));
});

test('tutor.db 只留學生身分與作答：沒有教職員、教職員 session、解鎖、稽核表', async () => {
  const { env } = await setup();
  const tables = env.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => r.name);
  for (const t of ['staff', 'staff_sessions', 'unlock_events', 'audit_log', 'auth_sessions', 'consent', 'codes']) assert.ok(!tables.includes(t), `tutor.db 不該有 ${t}`);
});

test('改密碼或停權會撤銷既有 session', async () => {
  const { as, adb } = await setup();
  const t = await as('teacher');
  assert.equal((await t.get('/admin/api/progress')).status, 200);
  upsertStaff(adb, 't1', 'teacher', 'new-password-0123');
  assert.equal((await t.get('/admin/api/progress')).status, 401);
  const ra = await as('ra');
  disableStaff(adb, 'ra1');
  assert.equal((await ra.get('/admin/api/progress')).status, 401);
  assert.ok(adb.prepare("SELECT 1 FROM audit_log WHERE action = 'staff_disable'").get());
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

test('解鎖前 progress 只給全班彙總', async () => {
  const { as } = await setup();
  const r = await (await as('teacher')).get('/admin/api/progress');
  assert.deepEqual(Object.keys(r.json).sort(), ['items', 'students_logged_in']);
  assert.equal(r.json.items[0].completed_students, 2);
  assert.ok(!r.text.includes('FAKE') && !/text|turn|consent|code/i.test(r.text));
});

test('解鎖後匯出：只有已同意者，以研究代碼呈現，不含學號與內部 id', async () => {
  const { as } = await setup();
  await (await as('ra')).post('/admin/api/unlock', { evidence: '成績已送出（測試）' });
  for (const who of ['teacher', 'ra']) {
    const r = await (await as(who)).get('/admin/api/export');
    assert.equal(r.status, 200);
    assert.deepEqual([...new Set(r.json.sessions.map(s => s.research_code))], ['R001']);
    assert.ok(!r.text.includes('FAKE'));
    assert.ok(!/student_id|session_id|portal_sub_hash|attempt_id/.test(r.text));
    assert.ok(r.json.sessions[0].turns.length >= 4);
  }
});

test('研究匯出預設關閉', async () => {
  const { as } = await setup({ researchEnabled: false });
  const ra = await as('ra');
  await ra.post('/admin/api/unlock', { evidence: '成績已送出（測試）' });
  const r = await ra.get('/admin/api/export');
  assert.equal(r.json.error, 'research_disabled');
});

test('解鎖需要證據文字；匯入格式錯誤回 400', async () => {
  const { as } = await setup();
  const ra = await as('ra');
  assert.equal((await ra.post('/admin/api/unlock', { evidence: '' })).status, 400);
  assert.equal((await ra.post('/admin/api/consent', { records: [{ student_number: 'X', status: 'maybe' }] })).status, 400);
  assert.equal((await ra.post('/admin/api/codes', { records: [{ student_number: 1 }] })).status, 400);
});

test('教職員登入 body 大小上限', async () => {
  const { app } = await setup();
  const r = await app.request('/admin/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'a', password: 'x'.repeat(5000) }) });
  assert.equal(r.status, 413);
});
