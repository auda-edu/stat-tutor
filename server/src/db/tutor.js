// tutor.db：學生身分與作答。以內部 student_id 關聯，不存學號（規格 §6）。
// 教職員帳號、教職員 session、解鎖事件與管理稽核都不在這裡（見 db/admin.js）。
import { openDb, applySchema } from './sqlite.js';

export const TUTOR_SCHEMA_VERSION = 2;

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
CREATE TABLE IF NOT EXISTS student_sessions (
  token_hash TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES students(student_id),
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
  -- 輪次版本：每寫入一組有效回合就 +1；作答必須帶上目前版本
  turn_version INTEGER NOT NULL DEFAULT 0,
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
  attempt_id TEXT,
  turn_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
-- 每個 (session, 輪次版本) 只會有一個學生回合：多一道保險
CREATE UNIQUE INDEX IF NOT EXISTS one_student_turn_per_version ON turns(session_id, turn_version) WHERE role = 'student';
-- 學生端的請求（request_id 由前端產生，用於重取結果）
CREATE TABLE IF NOT EXISTS requests (
  request_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(session_id),
  student_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  expected_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','done','failed','expired')),
  current_attempt_id TEXT,
  response_json TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS requests_session ON requests(session_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_per_session ON requests(session_id) WHERE status = 'pending';
-- 伺服器端 attempt：每次預留、接手、重試都產生新的 attempt（含有效期限與預期的輪次版本）
CREATE TABLE IF NOT EXISTS attempts (
  attempt_id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES requests(request_id),
  session_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  expected_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','done','failed','expired','discarded')),
  error TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS attempts_student_day ON attempts(student_id, created_at);
CREATE INDEX IF NOT EXISTS attempts_request ON attempts(request_id);
CREATE TABLE IF NOT EXISTS api_calls (
  call_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  request_id TEXT,
  attempt_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('tutor','grade','batch')),
  model TEXT NOT NULL,
  -- 用量未知（逾時、連線中斷）時 usage_known = 0，token 與 cost 為 NULL，不記成 0
  usage_known INTEGER NOT NULL,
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
-- 單一實例租約：避免兩個 student-api 同時跑（含啟動復原）
CREATE TABLE IF NOT EXISTS instance_lease (
  name TEXT PRIMARY KEY,
  instance_id TEXT NOT NULL,
  heartbeat_at INTEGER NOT NULL
);
`;

export function openTutorDb(file) {
  const db = openDb(file);
  applySchema(db, 'tutor.db', TUTOR_SCHEMA, TUTOR_SCHEMA_VERSION);
  return db;
}
