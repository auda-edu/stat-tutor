// 端到端檢查（假模型、合成名單）：對已啟動的 student-api 與 admin 走完一次流程，每一步都有斷言，失敗時非零退出。
// 用法：node scripts/e2e-check.js --roster <roster 目錄> [--student URL] [--admin URL]
//   教職員帳密：E2E_TEACHER=帳號:密碼、E2E_RA=帳號:密碼（不會印出）
//   需要 RESEARCH_ENABLED=true 的 admin 才能驗證解鎖後匯出。
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const STU = arg('--student', 'http://127.0.0.1:8787'), ADM = arg('--admin', 'http://127.0.0.1:8788');
const rosterDir = arg('--roster', 'roster-out');
const roster = fs.readFileSync(path.join(rosterDir, 'roster.csv'), 'utf8').trim().split('\n').slice(1).map(l => l.split(','));
const [tu, tp] = (process.env.E2E_TEACHER || '').split(':');
const [ru, rp] = (process.env.E2E_RA || '').split(':');
if (!tu || !tp || !ru || !rp) { console.error('請設定 E2E_TEACHER 與 E2E_RA'); process.exit(2); }

function jar(base) {
  let cookie = '';
  return async (method, url, body) => {
    const r = await fetch(base + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: r.status, d: await r.json().catch(() => ({})), setCookie: sc };
  };
}
let step = 0;
const check = (label, cond, detail = '') => { step++; assert.ok(cond, `${label} ${detail}`); console.log(`✔ ${String(step).padStart(2)} ${label}${detail ? '：' + detail : ''}`); };

// --post-restore：還原後的煙霧測試。用另一個假學生做新登入與一輪新作答（student UID 寫 tutor.db），
// 教職員新登入與匯入同意狀態（admin UID 寫 admin.db、research.db）。
if (process.argv.includes('--post-restore')) {
  try {
    const [login, token] = roster[1];
    const s = jar(STU);
    check('還原後：新學生登入', (await s('POST', '/api/login', { login, token })).status === 200);
    const v = (await s('POST', '/api/sessions', { concept: 'p', mode: 'pre' })).d.session;
    const r = await s('POST', `/api/sessions/${v.session_id}/answer`, { request_id: crypto.randomUUID(), text: 'p 值是兩組沒差的機率', turn_version: v.turn_version });
    check('還原後：新作答寫入成功', r.status === 200 && r.d.session.turn_version === 1 && r.d.session.rounds === 1, `status ${r.status}`);
    const t = jar(ADM), ra = jar(ADM);
    check('還原後：教師新登入', (await t('POST', '/admin/api/login', { username: tu, password: tp })).status === 200);
    const pg = await t('GET', '/admin/api/progress');
    check('還原後：還原前的完成資料仍在', pg.status === 200 && pg.d.items[0].completed_students >= 1);
    check('還原後：研究助理登入並寫入研究庫', (await ra('POST', '/admin/api/login', { username: ru, password: rp })).status === 200
      && (await ra('POST', '/admin/api/consent', { records: [{ student_number: 'FAKE045', status: 'withdrawn' }] })).status === 200);
    console.log(`還原後檢查通過（${step} 項）`);
    process.exit(0);
  } catch (e) { console.error(`✖ 還原後檢查失敗：${e.message}`); process.exit(1); }
}

try {
  const [login, token] = roster[0];
  const s = jar(STU);
  const lg = await s('POST', '/api/login', { login, token });
  check('學生登入', lg.status === 200 && /HttpOnly/i.test(lg.setCookie) && /SameSite=Lax/i.test(lg.setCookie), lg.setCookie.split(';').slice(1).map(x => x.trim()).join('; '));
  check('一次性密碼不能再用', (await jar(STU)('POST', '/api/login', { login, token })).status === 401);
  let v = (await s('POST', '/api/sessions', { concept: 'p', mode: 'pre' })).d.session;
  check('開始預習題', v.state === 'explain' && v.turn_version === 0 && v.messages[0].role === 'question');
  const url = `/api/sessions/${v.session_id}/answer`;
  const ans = async (text, id = crypto.randomUUID(), version = v.turn_version) => {
    const r = await s('POST', url, { request_id: id, text, turn_version: version });
    if (r.status === 200) v = r.d.session;
    return r;
  };
  let r = await ans('我是 110201001（a@cc.ncu.edu.tw），p 值就是兩組沒差的機率');
  check('第 1 輪追問', r.status === 200 && v.rounds === 1 && v.state === 'explain');
  check('作答已遮蔽', v.messages.some(m => m.role === 'student' && m.text.includes('[學號]') && m.text.includes('[email]')) && !JSON.stringify(v).includes('110201001'));
  const id2 = crypto.randomUUID();
  r = await ans('p 值是犯錯的機率', id2);
  check('第 2 輪追問', r.status === 200 && v.rounds === 2);
  r = await ans('p 值是犯錯的機率', id2, 1);
  check('同一 request_id 重播', r.status === 200 && r.d.replayed === true && r.d.session.rounds === 2);
  r = await s('POST', url, { request_id: crypto.randomUUID(), text: '舊分頁的答案', turn_version: 1 });
  check('舊版本作答被拒', r.status === 409 && r.d.error === 'version_conflict');
  r = await ans('還是不太確定，就是機率吧');
  check('第 3 輪後進入遷移題', r.status === 200 && v.rounds === 3 && v.state === 'transfer' && v.messages.at(-1).role === 'transfer');
  r = await ans('n 很大時小差異也會顯著，0.8 mmHg 的效果太小，沒有臨床意義');
  check('遷移題評分', r.status === 200 && v.state === 'done' && Number.isInteger(v.grade.score) && v.grade.score >= 0 && v.grade.score <= 3, `${v.grade.score} ${v.grade.label}`);
  check('完成後不能再作答', (await ans('再一次')).status === 409);

  const t = jar(ADM), ra = jar(ADM);
  check('教師登入', (await t('POST', '/admin/api/login', { username: tu, password: tp })).status === 200);
  const pg = await t('GET', '/admin/api/progress');
  check('教師看全班完成數', pg.status === 200 && pg.d.items[0].completed_students >= 1);
  check('解鎖前教師不能匯出', (await t('GET', '/admin/api/export')).status === 403);
  check('教師不能看同意狀態', (await t('GET', '/admin/api/consent')).status === 403);
  check('教師不能解鎖', (await t('POST', '/admin/api/unlock', { evidence: 'x'.repeat(10) })).status === 403);
  check('研究助理登入', (await ra('POST', '/admin/api/login', { username: ru, password: rp })).status === 200);
  check('匯入代碼對照', (await ra('POST', '/admin/api/codes', JSON.parse(fs.readFileSync(path.join(rosterDir, 'codes.json'), 'utf8')))).status === 200);
  check('匯入同意狀態', (await ra('POST', '/admin/api/consent', JSON.parse(fs.readFileSync(path.join(rosterDir, 'consent.json'), 'utf8')))).status === 200);
  check('解鎖前研究助理也不能匯出', (await ra('GET', '/admin/api/export')).status === 403);
  const u = await ra('POST', '/admin/api/unlock', { evidence: '【合成資料測試】成績系統送出時間 2027-01-20 10:00' });
  check('研究助理解鎖', u.status === 200 && /人工確認/.test(u.d.notice));
  const ex = await t('GET', '/admin/api/export');
  const text = JSON.stringify(ex.d);
  check('解鎖後教師匯出（只有已同意者、代碼化）', ex.status === 200 && ex.d.sessions.length >= 1 && ex.d.sessions.every(x => /^R\d+$/.test(x.research_code))
    && !/FAKE|student_id|session_id|110201001/.test(text), `${ex.d.sessions.length} 筆`);
  check('解鎖後教師仍不能看同意狀態', (await t('GET', '/admin/api/consent')).status === 403);
  const au = await ra('GET', '/admin/api/audit');
  check('稽核紀錄', au.status === 200 && au.d.audit.some(a => a.action === 'unlock') && au.d.audit.some(a => a.action === 'export'));
  console.log(`端到端檢查通過（${step} 項）`);
} catch (e) {
  console.error(`✖ 端到端檢查失敗：${e.message}`);
  process.exit(1);
}
