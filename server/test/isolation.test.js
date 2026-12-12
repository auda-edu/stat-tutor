// research.db 隔離：學生服務的程式碼路徑不得開啟 research.db
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, studentEnv, loginStudent, rid } from './helpers.js';
import { loadStudentConfig } from '../src/core/config.js';
import { openResearchDb } from '../src/db/research.js';

function importGraph(entry) {
  const seen = new Set();
  const walk = file => {
    if (seen.has(file)) return;
    seen.add(file);
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/(?:import|export)\s[^'"]*?from\s+['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
      walk(path.resolve(path.dirname(file), m[1] || m[2]));
    }
  };
  walk(entry);
  return [...seen].map(f => path.relative(ROOT, f).replace(/\\/g, '/'));
}

test('學生服務的匯入圖不含 db/research.js，也不提到 research.db', () => {
  const files = importGraph(path.join(ROOT, 'src/student/main.js'));
  assert.ok(files.includes('src/student/app.js') && files.includes('src/core/engine.js'));
  assert.ok(!files.some(f => /research/.test(f)), files.join(', '));
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(!/research\.db|RESEARCH_DB|researchDbPath|openResearchDb/.test(src.replace(/\/\/.*$/gm, '')), `${f} 提到研究資料庫`);
  }
});

test('學生服務設定不含 research.db 路徑', () => {
  process.env.RESEARCH_DB_PATH = '/should/not/leak/research.db';
  try {
    const cfg = loadStudentConfig();
    assert.ok(!JSON.stringify(cfg).includes('research'));
  } finally { delete process.env.RESEARCH_DB_PATH; }
});

test('執行期防護：STAT_TUTOR_SERVICE=student 時 openResearchDb 直接丟例外', () => {
  process.env.STAT_TUTOR_SERVICE = 'student';
  try { assert.throws(() => openResearchDb(':memory:'), /must not open research\.db/); }
  finally { delete process.env.STAT_TUTOR_SERVICE; }
});

test('學生服務跑完整流程後，資料目錄裡沒有 research.db', async () => {
  const env = await studentEnv();
  const c = await loginStudent(env);
  const s = (await c.post('/api/sessions', { concept: 'p', mode: 'pre' })).json.session;
  await c.post(`/api/sessions/${s.session_id}/answer`, { request_id: rid(), text: '在虛無假設為真時得到一樣極端資料的機率' });
  const found = fs.readdirSync(env.dir, { recursive: true }).filter(f => /research/.test(String(f)));
  assert.deepEqual(found, []);
});

test('docker-compose：student-api 不掛 research 卷、不掛 docker socket，設定 STAT_TUTOR_SERVICE=student', () => {
  const yml = fs.readFileSync(path.join(ROOT, '..', 'deploy', 'docker-compose.yml'), 'utf8');
  assert.ok(!/docker\.sock/.test(yml));
  const block = name => {
    const m = yml.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|^[a-z]|$(?![\\s\\S]))`, 'm'));
    assert.ok(m, `找不到服務 ${name}`);
    return m[1];
  };
  const stu = block('student-api');
  assert.ok(!/research/i.test(stu), 'student-api 區塊不應提到 research');
  assert.match(stu, /STAT_TUTOR_SERVICE[:=]\s*"?student/);
  assert.match(block('admin'), /research/);
});
