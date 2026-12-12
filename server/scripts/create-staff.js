// 建立教師或研究助理帳號：node scripts/create-staff.js <username> <teacher|ra>
// 密碼從環境變數 STAFF_PASSWORD 讀；沒設定就隨機產生並印出一次。
import { loadAdminConfig } from '../src/admin/config.js';
import { openTutorDb, audit } from '../src/db/tutor.js';
import { hashPassword, randomToken, uuid, iso } from '../src/core/util.js';

const [username, role] = process.argv.slice(2);
if (!username || !['teacher', 'ra'].includes(role)) {
  console.error('用法：node scripts/create-staff.js <username> <teacher|ra>');
  process.exit(2);
}
const db = openTutorDb(loadAdminConfig().tutorDbPath);
const pw = process.env.STAFF_PASSWORD || randomToken(12);
db.prepare(`INSERT INTO staff(staff_id, username, role, password_hash, created_at) VALUES (?,?,?,?,?)
  ON CONFLICT(username) DO UPDATE SET role = excluded.role, password_hash = excluded.password_hash, disabled = 0`)
  .run(uuid(), username, role, hashPassword(pw), iso());
audit(db, 'cli', 'staff_upsert', `${username}:${role}`);
console.log(`帳號 ${username}（${role}）已建立。${process.env.STAFF_PASSWORD ? '' : `密碼：${pw}`}`);
