// tutor.db：主資料庫。以內部 student_id 關聯，不存學號（規格 §6）。
import { openDb } from './sqlite.js';

export const TUTOR_SCHEMA = `
CREATE TABLE IF NOT EXISTS students (
  student_id TEXT PRIMARY KEY,
  portal_sub_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
-- 第 1 階段開發用登入：一次性密碼（只存雜湊），之後換 NCU Portal
CREATE TABLE IF NOT EXISTS dev_credentials (
  login TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE TABLE IF NOT EXISTS staff (
  staff_id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('teacher','ra')),
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  disabled INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('student','staff')),
  subject_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(student_id),
  block_id TEXT,
  concept_id TEXT NOT NULL,
  content_version TEXT NOT NULL,
  mode TEXT NOT NULL,
  feedback_type_assigned TEXT NOT NULL,
  feedback_type_used TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  model TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('explain','transfer','done','abandoned')),
  rounds INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  incident TEXT
);
CREATE INDEX IF NOT EXISTS sessions_student ON sessions(student_id, state);
CREATE TABLE IF NOT EXISTS turns (
  session_id TEXT NOT NULL REFERENCES sessions(session_id),
  seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('question','student','tutor','transfer')),
  text TEXT NOT NULL,
  request_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
-- 請求預留：短交易預留 → 交易外呼叫模型 → 短交易寫入
CREATE TABLE IF NOT EXISTS requests (
  request_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id),
  student_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','done','failed','expired')),
  response_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS requests_session ON requests(session_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_per_session ON requests(session_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS requests_student_day ON requests(student_id, created_at);
CREATE TABLE IF NOT EXISTS api_calls (
  call_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  request_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('tutor','grade','batch')),
  model TEXT NOT NULL,
  input_tokens INTEGER, cache_write_tokens INTEGER, cache_read_tokens INTEGER, output_tokens INTEGER,
  cost REAL,
  status TEXT NOT NULL,
  ms INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS grades (
  grade_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id),
  grader TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 3),
  label TEXT NOT NULL,
  justification TEXT,
  misconceptions TEXT,
  key_points_met TEXT,
  rubric_version TEXT,
  prompt_version TEXT,
  model TEXT,
  batch_job_id TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  at TEXT NOT NULL
);
`;

export function openTutorDb(file) {
  const db = openDb(file);
  db.exec(TUTOR_SCHEMA);
  return db;
}

export function audit(db, actor, action, target = null) {
  db.prepare('INSERT INTO audit_log(actor, action, target, at) VALUES (?,?,?,?)')
    .run(actor, action, target, new Date().toISOString());
}
