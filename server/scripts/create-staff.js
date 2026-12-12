// 建立或更新教職員帳號（改密碼會撤銷該帳號所有既有 session）：
//   STAFF_PASSWORD_FILE=/path/pw node scripts/create-staff.js <username> <teacher|ra>
//   （或 STAFF_PASSWORD=...；兩者都沒有就隨機產生，寫到 --password-out 指定的檔案，權限 600，不印在終端）
// 停權（同時撤銷 session）：node scripts/create-staff.js --disable <username>
import fs from 'node:fs';
import { loadAdminConfig } from '../src/admin/config.js';
import { openAdminDb } from '../src/db/admin.js';
import { upsertStaff, disableStaff, randomToken } from '../src/admin/staff.js';

const args = process.argv.slice(2);
const adb = openAdminDb(loadAdminConfig().adminDbPath);
if (args[0] === '--disable') {
  if (!args[1]) { console.error('用法：node scripts/create-staff.js --disable <username>'); process.exit(2); }
  console.log(disableStaff(adb, args[1]) ? '已停權，既有 session 已撤銷。' : '找不到帳號。');
  process.exit(0);
}
const [username, role] = args;
if (!username || !['teacher', 'ra'].includes(role)) {
  console.error('用法：node scripts/create-staff.js <username> <teacher|ra> [--password-out 檔案]');
  process.exit(2);
}
let pw = process.env.STAFF_PASSWORD_FILE ? fs.readFileSync(process.env.STAFF_PASSWORD_FILE, 'utf8').trim() : process.env.STAFF_PASSWORD;
let outFile = null;
if (!pw) {
  const i = args.indexOf('--password-out');
  if (i < 0 || !args[i + 1]) { console.error('請提供 STAFF_PASSWORD_FILE／STAFF_PASSWORD，或用 --password-out 指定隨機密碼的輸出檔'); process.exit(2); }
  outFile = args[i + 1];
  pw = randomToken(15);
  fs.writeFileSync(outFile, pw + '\n', { mode: 0o600, flag: 'wx' });
}
if (pw.length < 10) { console.error('密碼至少 10 字元'); process.exit(2); }
upsertStaff(adb, username, role, pw);
console.log(`帳號 ${username}（${role}）已建立或更新${outFile ? `；密碼已寫入 ${outFile}` : ''}。`);
