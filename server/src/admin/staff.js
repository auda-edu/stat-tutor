// 教職員帳號與 session（admin.db）。
import { sha256, randomToken, hashPassword, verifyPassword, uuid, iso, tx } from '../core/util.js';
import { audit, revokeStaffSessions } from '../db/admin.js';

export function upsertStaff(adb, username, role, password) {
  return tx(adb, () => {
    const ex = adb.prepare('SELECT staff_id FROM staff WHERE username = ?').get(username);
    const now = iso();
    if (ex) {
      adb.prepare('UPDATE staff SET role = ?, password_hash = ?, password_changed_at = ?, disabled = 0 WHERE staff_id = ?')
        .run(role, hashPassword(password), now, ex.staff_id);
      const n = revokeStaffSessions(adb, ex.staff_id);
      audit(adb, 'cli', 'staff_password_change', `${username}:${role}:revoked=${n}`);
      return ex.staff_id;
    }
    const id = uuid();
    adb.prepare('INSERT INTO staff(staff_id, username, role, password_hash, created_at, password_changed_at) VALUES (?,?,?,?,?,?)')
      .run(id, username, role, hashPassword(password), now, now);
    audit(adb, 'cli', 'staff_create', `${username}:${role}`);
    return id;
  });
}

export function disableStaff(adb, username) {
  return tx(adb, () => {
    const s = adb.prepare('SELECT staff_id FROM staff WHERE username = ?').get(username);
    if (!s) return false;
    adb.prepare('UPDATE staff SET disabled = 1 WHERE staff_id = ?').run(s.staff_id);
    const n = revokeStaffSessions(adb, s.staff_id);
    audit(adb, 'cli', 'staff_disable', `${username}:revoked=${n}`);
    return true;
  });
}

export function staffLogin(adb, username, password, ttlHours) {
  if (typeof username !== 'string' || typeof password !== 'string' || username.length > 64 || password.length > 256) return null;
  const s = adb.prepare('SELECT staff_id, username, role, password_hash, disabled FROM staff WHERE username = ?').get(username);
  if (!s || s.disabled || !verifyPassword(password, s.password_hash)) {
    audit(adb, username.slice(0, 64) || '?', 'login_failed');
    return null;
  }
  const token = randomToken(32);
  tx(adb, () => {
    adb.prepare('INSERT INTO staff_sessions(token_hash, staff_id, created_at, expires_at) VALUES (?,?,?,?)')
      .run(sha256(token), s.staff_id, iso(), Date.now() + ttlHours * 3600_000);
    audit(adb, s.username, 'login');
  });
  return { token, role: s.role };
}

export function getStaff(adb, token) {
  if (!token || token.length > 200) return null;
  const row = adb.prepare(`SELECT st.staff_id, st.username, st.role, st.disabled, ss.expires_at FROM staff_sessions ss
    JOIN staff st ON st.staff_id = ss.staff_id WHERE ss.token_hash = ?`).get(sha256(token));
  if (!row || row.disabled || row.expires_at < Date.now()) return null;
  return row;
}
export function deleteStaffSession(adb, token) {
  if (token) adb.prepare('DELETE FROM staff_sessions WHERE token_hash = ?').run(sha256(token));
}

export { randomToken };
