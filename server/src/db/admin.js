// admin.db：只有 admin 服務可寫。教職員帳號、教職員 session、解鎖事件、管理與研究稽核。
// 解鎖事件與它的稽核在同一個資料庫，才能在同一交易內寫入。學生服務不得匯入本檔。
import { openDb, applySchema } from './sqlite.js';

export const ADMIN_SCHEMA_VERSION = 1;
import { tx } from '../core/util.js';

export const ADMIN_SCHEMA = `
CREATE TABLE IF NOT EXISTS staff (
  staff_id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('teacher','ra')),
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  password_changed_at TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS staff_sessions (
  token_hash TEXT PRIMARY KEY,
  staff_id TEXT NOT NULL REFERENCES staff(staff_id),
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS unlock_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  course_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  evidence TEXT NOT NULL,
  at TEXT NOT NULL
);
-- admin 服務的單實例租約（還原前確認 admin 已停止）
CREATE TABLE IF NOT EXISTS instance_lease (
  name TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  heartbeat_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  at TEXT NOT NULL
);
`;

export function openAdminDb(file) {
  if (process.env.STAT_TUTOR_SERVICE === 'student') throw new Error('student service must not open admin.db');
  const db = openDb(file);
  applySchema(db, 'admin.db', ADMIN_SCHEMA, ADMIN_SCHEMA_VERSION);
  return db;
}

export function audit(adb, actor, action, target = null) {
  adb.prepare('INSERT INTO audit_log(actor, action, target, at) VALUES (?,?,?,?)').run(actor, action, target, new Date().toISOString());
}

export function isUnlocked(adb, courseId) {
  return !!adb.prepare('SELECT 1 FROM unlock_events WHERE course_id = ? LIMIT 1').get(courseId);
}

// 解鎖事件與稽核同一交易
export function recordUnlock(adb, courseId, actor, evidence) {
  return tx(adb, () => {
    const at = new Date().toISOString();
    adb.prepare('INSERT INTO unlock_events(course_id, actor, evidence, at) VALUES (?,?,?,?)').run(courseId, actor, evidence, at);
    audit(adb, actor, 'unlock', courseId);
    return at;
  });
}

// 改密碼或停權時撤銷所有既有 session
export function revokeStaffSessions(adb, staffId) {
  return Number(adb.prepare('DELETE FROM staff_sessions WHERE staff_id = ?').run(staffId).changes);
}
