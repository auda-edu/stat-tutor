const $ = id => document.getElementById(id);
async function api(method, url, body) {
  const r = await fetch(url, { method, credentials: 'same-origin', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, d: await r.json().catch(() => ({})) };
}
async function boot() {
  const me = await api('GET', '/admin/api/me');
  if (me.status === 401) { $('loginBox').hidden = false; $('app').hidden = true; return; }
  $('loginBox').hidden = true; $('app').hidden = false;
  $('who').textContent = `${me.d.username}（${me.d.role === 'ra' ? '研究助理' : '教師'}）`;
  const isRa = me.d.role === 'ra';
  $('raUnlock').hidden = !isRa || me.d.unlocked; $('raTools').hidden = !isRa;
  $('lock').textContent = me.d.unlocked ? '已解鎖（成績已送出）。' : '鎖定中：課程成績正式送出前，不能檢視逐字稿或匯出。';
  const p = await api('GET', '/admin/api/progress');
  $('progress').innerHTML = '';
  const t = document.createElement('table');
  t.innerHTML = '<tr><th>概念</th><th>模式</th><th>完成人數</th></tr>';
  for (const i of p.d.items || []) { const tr = t.insertRow(); for (const v of [i.concept, i.mode, `${i.completed_students} / ${p.d.students_logged_in}（已登入人數）`]) tr.insertCell().textContent = v; }
  $('progress').append(t);
}
$('doLogin').onclick = async () => {
  const r = await api('POST', '/admin/api/login', { username: $('u').value, password: $('p').value });
  if (r.status !== 200) { $('loginSt').textContent = '登入失敗'; return; }
  $('p').value = ''; boot();
};
$('logout').onclick = async () => { await api('POST', '/admin/api/logout', {}); boot(); };
$('unlock').onclick = async () => { const r = await api('POST', '/admin/api/unlock', { evidence: $('evidence').value }); if (r.status !== 200) alert(r.d.error); boot(); };
const imp = path => async () => { let b; try { b = JSON.parse($('imp').value); } catch { $('impSt').textContent = 'JSON 格式錯誤'; return; }
  const r = await api('POST', path, b); $('impSt').textContent = r.status === 200 ? `已匯入 ${r.d.count} 筆` : r.d.error; };
$('impCodes').onclick = imp('/admin/api/codes');
$('impConsent').onclick = imp('/admin/api/consent');
$('viewConsent').onclick = async () => { const r = await api('GET', '/admin/api/consent'); $('raOut').textContent = JSON.stringify(r.d, null, 2); };
$('export').onclick = async () => {
  const r = await api('GET', '/admin/api/export');
  if (r.status !== 200) { $('expSt').textContent = r.d.error === 'locked' ? '尚未解鎖' : r.d.error === 'research_disabled' ? '研究匯出未啟用（RESEARCH_ENABLED）' : '無權限'; return; }
  const url = URL.createObjectURL(new Blob([JSON.stringify(r.d, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a'); a.href = url; a.download = `stat-tutor-export-${r.d.exported_at.slice(0, 10)}.json`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000); $('expSt').textContent = `已匯出 ${r.d.sessions.length} 筆`;
};
boot();
