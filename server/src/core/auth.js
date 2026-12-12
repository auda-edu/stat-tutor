// 學生身分驗證抽象層。第 1 階段：開發用帳號（合成名單 + 一次性密碼）。
// 之後換 NCU Portal（OIDC/OAuth）：實作同一介面，verify() 改成驗證登入回呼，回傳穩定識別 sub。
// 教職員登入在 src/admin/staff.js，用的是 admin.db。
import { sha256, randomToken, subHash, uuid, iso, tx } from './util.js';

export const MAX_LOGIN_FIELD = 128;

export class DevTokenAuthProvider {
  constructor(db) { this.db = db; this.id = 'dev'; }
  // 在呼叫端的交易內執行：驗證並消耗一次性密碼。成功回傳 { sub }。
  verifyAndConsume({ login, token } = {}) {
    if (typeof login !== 'string' || typeof token !== 'string' || !login || !token) return null;
    if (login.length > MAX_LOGIN_FIELD || token.length > MAX_LOGIN_FIELD) return null;
    const row = this.db.prepare('SELECT token_hash, consumed_at FROM dev_credentials WHERE login = ?').get(login);
    if (!row || row.consumed_at || row.token_hash !== sha256(token)) return null;
    const r = this.db.prepare('UPDATE dev_credentials SET consumed_at = ? WHERE login = ? AND consumed_at IS NULL').run(iso(), login);
    return r.changes === 1 ? { sub: login } : null;
  }
}

export function createAuthProvider(name, db) {
  if (name === 'dev') return new DevTokenAuthProvider(db);
  throw new Error(`未支援的 AUTH_PROVIDER：${name}（NCU Portal 待第 0 階段確認協定）`);
}

// 發給開發帳號一次性密碼（合成名單產生器用）
export function issueDevToken(db, login) {
  const token = randomToken(12);
  db.prepare(`INSERT INTO dev_credentials(login, token_hash, issued_at, consumed_at) VALUES (?,?,?,NULL)
    ON CONFLICT(login) DO UPDATE SET token_hash = excluded.token_hash, issued_at = excluded.issued_at, consumed_at = NULL`)
    .run(login, sha256(token), iso());
  return token;
}

function studentForSub(db, pepper, providerId, sub) {
  const h = subHash(pepper, providerId, sub);
  const row = db.prepare('SELECT student_id FROM students WHERE portal_sub_hash = ?').get(h);
  if (row) return row.student_id;
  const id = uuid();
  db.prepare('INSERT INTO students(student_id, portal_sub_hash, created_at) VALUES (?,?,?)').run(id, h, iso());
  return id;
}

// 消耗憑證、建立學生、建立 session 在同一個短交易：不會出現「憑證已消耗但 session 沒建立」。
export function studentLogin(db, provider, pepper, ttlHours, credentials) {
  return tx(db, () => {
    const who = provider.verifyAndConsume(credentials);
    if (!who) return null;
    const studentId = studentForSub(db, pepper, provider.id, who.sub);
    const token = randomToken(32);
    db.prepare('INSERT INTO student_sessions(token_hash, student_id, created_at, expires_at) VALUES (?,?,?,?)')
      .run(sha256(token), studentId, iso(), Date.now() + ttlHours * 3600_000);
    return { token, studentId };
  });
}
export function getStudentSession(db, token) {
  if (!token || token.length > 200) return null;
  const row = db.prepare('SELECT student_id, expires_at FROM student_sessions WHERE token_hash = ?').get(sha256(token));
  return row && row.expires_at >= Date.now() ? row.student_id : null;
}
export function deleteStudentSession(db, token) {
  if (token) db.prepare('DELETE FROM student_sessions WHERE token_hash = ?').run(sha256(token));
}

// Secure 時用 __Host- 前綴：瀏覽器強制 Secure、Path=/、不得有 Domain（host-only）
export const cookieName = (cfg, base) => (cfg.cookieSecure ? `__Host-${base}` : base);
export const cookieOptions = cfg => ({
  httpOnly: true, sameSite: 'Lax', secure: !!cfg.cookieSecure, path: '/', maxAge: cfg.sessionTtlHours * 3600,
});
