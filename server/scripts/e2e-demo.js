// 端到端示範（假模型、合成名單）：對已啟動的 student-api 與 admin 走完一次流程並印出紀錄。
// 用法：node scripts/e2e-demo.js --roster roster-out [--student http://127.0.0.1:8787] [--admin http://127.0.0.1:8788]
//        教職員帳密從 E2E_TEACHER=帳號:密碼、E2E_RA=帳號:密碼 讀。
import fs from 'node:fs';
import path from 'node:path';

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const STU = arg('--student', 'http://127.0.0.1:8787'), ADM = arg('--admin', 'http://127.0.0.1:8788');
const rosterDir = arg('--roster', 'roster-out');
const roster = fs.readFileSync(path.join(rosterDir, 'roster.csv'), 'utf8').trim().split('\n').slice(1).map(l => l.split(','));

function jar(base) {
  let cookie = '';
  return async (method, url, body) => {
    const r = await fetch(base + url, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    return { status: r.status, d: await r.json().catch(() => ({})), setCookie: sc };
  };
}
const show = (label, r, pick = d => d) => console.log(`${label.padEnd(34)} → ${r.status} ${JSON.stringify(pick(r.d))}`);
const lastMsgs = s => s.messages.slice(-2).map(m => `[${m.role}] ${m.text.slice(0, 40)}`);

const [login, token] = roster[0];
const s = jar(STU);
console.log(`== 學生 ${login}（合成名單）==`);
const lg = await s('POST', '/api/login', { login, token });
show('登入', lg); console.log('  Set-Cookie 屬性：', lg.setCookie.split(';').slice(1).map(x => x.trim()).join('; '));
show('同一密碼再登入一次', await jar(STU)('POST', '/api/login', { login, token }));
const st = await s('POST', '/api/sessions', { concept: 'p', mode: 'pre' });
const sess = st.d.session;
show('開始預習題', st, d => ({ state: d.session.state, question: d.session.concept.question.slice(0, 30) + '…' }));
const answer = async (label, text, id = crypto.randomUUID()) => {
  const r = await s('POST', `/api/sessions/${sess.session_id}/answer`, { request_id: id, text });
  show(label, r, d => d.session ? { state: d.session.state, rounds: d.session.rounds, last: lastMsgs(d.session), grade: d.session.grade, replayed: d.replayed } : d);
  return r;
};
await answer('初答（含學號與 email，會被遮蔽）', '我是 110201001（a@cc.ncu.edu.tw），p 值就是兩組沒差的機率');
const rid = crypto.randomUUID();
await answer('追問 1 回答', 'p 值是犯錯的機率', rid);
await answer('同一 request_id 重送（冪等）', 'p 值是犯錯的機率', rid);
await answer('追問 2 回答', '在虛無假設為真的前提下，得到一樣極端或更極端資料的機率');
await answer('遷移題回答', 'n 很大時小差異也會顯著，0.8 mmHg 的效果太小，沒有臨床意義');
await answer('完成後再作答', '再試一次');

console.log('\n== 教師（解鎖前）==');
const [tu, tp] = (process.env.E2E_TEACHER || 'teacher1:t-pass-123').split(':');
const [ru, rp] = (process.env.E2E_RA || 'ra1:ra-pass-123').split(':');
const t = jar(ADM), ra = jar(ADM);
show('教師登入', await t('POST', '/admin/api/login', { username: tu, password: tp }));
show('全班完成數', await t('GET', '/admin/api/progress'));
show('逐字稿／匯出', await t('GET', '/admin/api/export'));
show('同意狀態', await t('GET', '/admin/api/consent'));
show('執行解鎖', await t('POST', '/admin/api/unlock', { evidence: 'x'.repeat(10) }));

console.log('\n== 研究助理 ==');
show('RA 登入', await ra('POST', '/admin/api/login', { username: ru, password: rp }));
show('匯入代碼對照', await ra('POST', '/admin/api/codes', JSON.parse(fs.readFileSync(path.join(rosterDir, 'codes.json'), 'utf8'))));
show('匯入同意狀態', await ra('POST', '/admin/api/consent', JSON.parse(fs.readFileSync(path.join(rosterDir, 'consent.json'), 'utf8'))));
show('解鎖前匯出', await ra('GET', '/admin/api/export'));
show('解鎖（記錄操作者與證據）', await ra('POST', '/admin/api/unlock', { evidence: '【合成資料測試】成績系統送出時間 2027-01-20 10:00' }));

console.log('\n== 解鎖後 ==');
const ex = await t('GET', '/admin/api/export');
show('教師匯出', ex, d => ({ sessions: d.sessions?.length, first: d.sessions?.[0] && { research_code: d.sessions[0].research_code, state: d.sessions[0].state, turns: d.sessions[0].turns.length, grade: d.sessions[0].grades[0]?.score, student_turn_1: d.sessions[0].turns[1]?.text } }));
show('教師看同意狀態（仍禁止）', await t('GET', '/admin/api/consent'));
show('稽核紀錄（RA）', await ra('GET', '/admin/api/audit'), d => d.audit.slice(0, 6).map(a => `${a.actor}:${a.action}`));
