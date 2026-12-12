// 合成名單產生器：產生約 45 個「明顯是假資料」的學生帳號與一次性密碼。
// 用法：node scripts/gen-roster.js [--n 45] [--out ./roster-out]
// 會寫入 tutor.db 的 dev_credentials，並輸出：
//   <out>/roster.csv        登入帳號、一次性密碼（只給測試者，不進 git）
//   <out>/codes.json        假學號 ↔ 研究代碼（給研究助理用 /admin/api/codes 匯入）
//   <out>/consent.json      假同意狀態（約 80% 同意，其餘拒絕或撤回）
import fs from 'node:fs';
import path from 'node:path';
import { loadStudentConfig } from '../src/core/config.js';
import { openTutorDb } from '../src/db/tutor.js';
import { issueDevToken } from '../src/core/auth.js';

export function fakeRoster(n = 45) {
  return Array.from({ length: n }, (_, i) => {
    const k = String(i + 1).padStart(3, '0');
    // FAKE 前綴：不是 9 位數、不可能與真學號混淆
    return { student_number: `FAKE${k}`, display: `假學生${k}`, research_code: `R${k}`,
      consent: i % 10 === 8 ? 'declined' : i % 10 === 9 ? 'withdrawn' : 'consented' };
  });
}

export function writeRoster(db, outDir, n = 45) {
  const people = fakeRoster(n);
  fs.mkdirSync(outDir, { recursive: true });
  const lines = ['login,one_time_token,display'];
  for (const p of people) lines.push(`${p.student_number},${issueDevToken(db, p.student_number)},${p.display}`);
  fs.writeFileSync(path.join(outDir, 'roster.csv'), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(outDir, 'codes.json'), JSON.stringify({ records: people.map(p => ({ student_number: p.student_number, research_code: p.research_code })) }, null, 2));
  fs.writeFileSync(path.join(outDir, 'consent.json'), JSON.stringify({ records: people.map(p => ({ student_number: p.student_number, status: p.consent, signed_at: p.consent === 'declined' ? null : '2026-12-01T00:00:00Z' })) }, null, 2));
  return people;
}

if (process.argv[1] && process.argv[1].replace(/\\/g, '/').endsWith('scripts/gen-roster.js')) {
  const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  process.umask(0o007);
  const cfg = loadStudentConfig();
  const db = openTutorDb(cfg.tutorDbPath);
  const out = path.resolve(arg('--out', 'roster-out'));
  const people = writeRoster(db, out, parseInt(arg('--n', '45'), 10));
  console.log(`已產生 ${people.length} 個假學生帳號，輸出在 ${out}（含一次性密碼，請勿提交到 git）`);
}
