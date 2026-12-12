// 身分驗證抽象層。第 1 階段：開發用帳號（合成名單 + 一次性密碼）。
// 之後換 NCU Portal（OIDC/OAuth）：實作同一介面，authenticate() 改成處理登入回呼，回傳穩定識別 sub。
import { sha256, randomToken, subHash, uuid, iso } from './util.js';

export class DevTokenAuthProvider {
  constructor(db) { this.db = db; this.id = 'dev'; }
  // credentials: { login, token }。成功回傳 { sub }，一次性密碼用過即失效。
  authenticate({ login, token } = {}) {
    if (typeof login !== 'string' || typeof token !== 'string' || !login || !token) return null;
    const row = this.db.prepare('SELECT token_hash, consumed_at FROM dev_credentials WHERE login = ?').get(login);
    if (!row || row.consumed_at) return null;
    if (row.token_hash !== sha256(token)) return null;
    const r = this.db.prepare('UPDATE dev_credentials SET consumed_at = ? WHERE login = ? AND consumed_at IS NULL').run(iso(), login);
    if (r.changes !== 1) return null;
    return { sub: login };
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

export function studentForSub(db, pepper, providerId, sub) {
  const h = subHash(pepper, providerId, sub);
  const row = db.prepare('SELECT student_id FROM students WHERE portal_sub_hash = ?').get(h);
  if (row) return row.student_id;
  const id = uuid();
  db.prepare('INSERT INTO students(student_id, portal_sub_hash, created_at) VALUES (?,?,?)').run(id, h, iso());
  return id;
}

// 登入工作階段（cookie 存隨機 token，資料庫只存雜湊）
export function createAuthSession(db, kind, subjectId, ttlHours) {
  const token = randomToken(32);
  db.prepare('INSERT INTO auth_sessions(token_hash, kind, subject_id, created_at, expires_at) VALUES (?,?,?,?,?)')
    .run(sha256(token), kind, subjectId, iso(), Date.now() + ttlHours * 3600_000);
  return token;
}
export function getAuthSession(db, token, kind) {
  if (!token) return null;
  const row = db.prepare('SELECT kind, subject_id, expires_at FROM auth_sessions WHERE token_hash = ?').get(sha256(token));
  if (!row || row.kind !== kind || row.expires_at < Date.now()) return null;
  return row.subject_id;
}
export function deleteAuthSession(db, token) {
  if (token) db.prepare('DELETE FROM auth_sessions WHERE token_hash = ?').run(sha256(token));
}

export const cookieOptions = cfg => ({
  httpOnly: true, sameSite: 'Lax', secure: !!cfg.cookieSecure, path: '/', maxAge: cfg.sessionTtlHours * 3600,
});
