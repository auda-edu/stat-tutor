// 一次作答的送出流程（與畫面無關，可單獨測試）。
// sub 是凍結的 { sessionId, requestId, text, version }：送出後不再讀畫面上的狀態，重送一律用同一組值。
// isCurrent()：畫面是否仍在這一輪（切換題目、登出、重新登入時回傳 false）——之後的回覆一律忽略、停止輪詢。
export async function submitAnswer({ api, sub, isCurrent, sleep = ms => new Promise(r => setTimeout(r, ms)), maxTries = 20 }) {
  for (let i = 0; i < maxTries; i++) {
    if (!isCurrent()) return { kind: 'cancelled' };
    let r;
    try { r = await api('POST', `/api/sessions/${sub.sessionId}/answer`, { request_id: sub.requestId, text: sub.text, turn_version: sub.version }); }
    catch { await sleep(1500); continue; }                       // 斷線：同一 request_id 重送
    if (!isCurrent()) return { kind: 'cancelled' };
    if (r.status === 202) { await sleep(1500); continue; }       // 伺服器還在處理
    if (r.status === 200) {
      const s = r.d.session;
      if (!s || s.session_id !== sub.sessionId) return { kind: 'cancelled' };
      return { kind: 'ok', session: s };
    }
    return { kind: 'error', status: r.status, error: r.d && r.d.error };
  }
  return { kind: 'error', error: 'gave_up' };
}

export function makeSubmission(session, requestId, text) {
  return Object.freeze({ sessionId: session.session_id, requestId, text, version: session.turn_version });
}
