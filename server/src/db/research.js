// research.db：研究資料庫（同意、代碼對照）。只有 admin（研究服務）可以開啟。
// 學生服務的程式碼路徑不得匯入本檔：test/isolation.test.js 檢查匯入圖，這裡在執行期再擋一次。
import { openDb, applySchema } from './sqlite.js';

export const RESEARCH_SCHEMA_VERSION = 2;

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
`;

export function openResearchDb(file) {
  if (process.env.STAT_TUTOR_SERVICE === 'student') {
    throw new Error('student service must not open research.db');
  }
  const db = openDb(file);
  applySchema(db, 'research.db', RESEARCH_SCHEMA, RESEARCH_SCHEMA_VERSION);
  return db;
}
