// 學生端：只送作答文字、request_id、目前輪次版本（session_id 在網址上）。狀態由伺服器掌握，不用 localStorage。
const $ = id => document.getElementById(id);

import { newRequestId } from './rid.js';
let S = null;            // 伺服器回傳的 session 檢視
let pendingReq = null;   // { id, text, version }：送出後到成功前保留，斷線重送用同一個 request_id 與版本

async function api(method, url, body) {
  const r = await fetch(url, { method, credentials: 'same-origin',
    headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  return { status: r.status, d };
}

const ERR = { login_failed: '帳號或一次性密碼不正確（一次性密碼只能用一次）。', rate_limited: '今天的作答次數已達上限。',
  busy: '上一筆作答還在處理中，請稍候。', timeout: 'AI 回應逾時，請再送出一次。', upstream: 'AI 暫時沒有回應，請再送出一次。',
  invalid_output: 'AI 回應格式有誤，請再送出一次。', attempt_expired: '處理逾時，請再送出一次。',
  version_conflict: '這一題在別的分頁或裝置已經有進度，畫面已更新；你的答案還在輸入框，確認後再送出。', session_closed: '這一題已經完成。', too_long: '回答太長了，請精簡到 1500 字以內。' };

function bubble(role, text) {
  const d = document.createElement('div');
  d.className = 'msg ' + (role === 'student' ? 's' : role === 'transfer' ? 't' : 'b');
  const w = document.createElement('span'); w.className = 'who';
  w.textContent = role === 'student' ? '你' : role === 'transfer' ? '遷移題' : 'AI 助教';
  d.append(w, document.createTextNode(text));
  $('log').append(d);
}

function render() {
  const c = S.concept;
  $('qbox').innerHTML = '';
  const tag = document.createElement('span'); tag.className = 'tag'; tag.textContent = `${c.mode_name}｜${c.name}`;
  const p = document.createElement('p'); p.textContent = c.question;
  $('qbox').append(tag, p);
  if (c.r_output) { const pre = document.createElement('pre'); pre.className = 'r'; pre.textContent = c.r_output; $('qbox').append(pre); }
  $('log').innerHTML = '';
  for (const m of S.messages) bubble(m.role === 'question' ? 'tutor' : m.role, m.role === 'transfer' ? '最後一題，請把剛剛的想法用在新情境：\n\n' + m.text.replace(/^遷移題：/, '') : m.text);
  [...$('meter').children].forEach((el, i) => el.classList.toggle('on', i < S.rounds));
  const open = S.state === 'explain' || S.state === 'transfer';
  $('anslab').textContent = S.state === 'transfer' ? '你對遷移題的回答' : '你的解釋';
  $('ans').disabled = !open; $('send').disabled = !open;
  $('rub').innerHTML = '';
  if (S.grade) {
    $('snum').innerHTML = ''; $('snum').append(String(S.grade.score)); const sm = document.createElement('small'); sm.textContent = ' / 3'; $('snum').append(sm);
    $('slvl').textContent = S.grade.label; $('sjust').textContent = S.grade.justification;
    for (const r of S.rubric) { const d = document.createElement('div'); d.textContent = `${r.s} ${r.l}`; d.classList.toggle('on', r.s === S.grade.score); $('rub').append(d); }
    $('score').hidden = false;
    $('st').textContent = '本題完成，紀錄已存在伺服器。';
  } else $('score').hidden = true;
  $('log').lastElementChild?.scrollIntoView({ block: 'nearest' });
}

function status(msg, warn) { $('st').textContent = msg || ''; $('st').classList.toggle('warn', !!warn); }

async function boot() {
  const me = await api('GET', '/api/me');
  if (me.status === 401) { $('loginBox').hidden = false; $('app').hidden = true; return; }
  $('loginBox').hidden = true; $('app').hidden = false;
  $('startRow').innerHTML = '';
  for (const o of me.d.offered) {
    const b = document.createElement('button'); b.className = 'go'; b.textContent = `開始：${o.name}（${o.mode_name}）`;
    b.onclick = async () => { const r = await api('POST', '/api/sessions', { concept: o.concept, mode: o.mode }); if (r.status === 200) { S = r.d.session; pendingReq = null; status(''); render(); } };
    $('startRow').append(b);
  }
  const cur = await api('GET', '/api/sessions/current');
  if (cur.d.session) { S = cur.d.session; render(); }
}

async function send() {
  const text = $('ans').value.trim();
  if (!S || !text) { status('先寫下你的想法再送出。'); return; }
  if (!pendingReq || pendingReq.text !== text || pendingReq.version !== S.turn_version) pendingReq = { id: newRequestId(), text, version: S.turn_version };
  $('send').disabled = true; $('ans').disabled = true;
  status(S.state === 'transfer' ? '評分中…' : '助教思考中…');
  for (let attempt = 0; attempt < 20; attempt++) {
    let r;
    try { r = await api('POST', `/api/sessions/${S.session_id}/answer`, { request_id: pendingReq.id, text, turn_version: pendingReq.version }); }
    catch { await new Promise(ok => setTimeout(ok, 1500)); continue; }   // 斷線：同一 request_id 重送
    if (r.status === 202) { await new Promise(ok => setTimeout(ok, 1500)); continue; }  // 伺服器還在處理
    if (r.status === 200) { S = r.d.session; pendingReq = null; $('ans').value = ''; status(''); render(); return; }
    if (r.status === 401) return boot();
    status(ERR[r.d.error] || '發生錯誤，請再送出一次。', true);
    if (r.d.error === 'version_conflict' || r.d.error === 'superseded') {
      const v = await api('GET', `/api/sessions/${S.session_id}`); S = v.d.session; pendingReq = null; render();
      $('ans').value = text; status(ERR.version_conflict, true);
      if (S.state === 'done') return;
      break;
    }
    if (r.d.error === 'session_closed') { const v = await api('GET', `/api/sessions/${S.session_id}`); S = v.d.session; render(); return; }
    break;
  }
  $('send').disabled = false; $('ans').disabled = false;
}

$('doLogin').onclick = async () => {
  const r = await api('POST', '/api/login', { login: $('login').value.trim(), token: $('token').value.trim() });
  if (r.status !== 200) { $('loginSt').textContent = ERR[r.d.error] || '登入失敗'; return; }
  $('token').value = ''; boot();
};
$('logout').onclick = async () => { await api('POST', '/api/logout', {}); S = null; $('log').innerHTML = ''; boot(); };
$('send').onclick = send;
$('ans').addEventListener('keydown', e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(); });
boot();
