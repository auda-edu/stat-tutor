// research.db：研究資料庫（同意、代碼對照、解鎖事件）。
// 只有 admin（研究服務）可以開啟。學生服務的程式碼路徑不得匯入本檔：
// test/isolation.test.js 會檢查匯入圖，另外這裡在執行期再擋一次。
import { openDb } from './sqlite.js';

export const RESEARCH_SCHEMA = `
CREATE TABLE IF NOT EXISTS consent (
  student_number TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('consented','declined','withdrawn')),
  signed_at TEXT,
  withdrawn_at TEXT,
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS codes (
  student_number TEXT PRIMARY KEY,
  research_code TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS unlock_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  course_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  evidence TEXT NOT NULL,
  at TEXT NOT NULL
);
`;

export function openResearchDb(file) {
  if (process.env.STAT_TUTOR_SERVICE === 'student') {
    throw new Error('student service must not open research.db');
  }
  const db = openDb(file);
  db.exec(RESEARCH_SCHEMA);
  return db;
}

export function isUnlocked(rdb, courseId) {
  return !!rdb.prepare('SELECT 1 FROM unlock_events WHERE course_id = ? LIMIT 1').get(courseId);
}
