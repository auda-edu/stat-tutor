// 隔離：學生服務的程式碼路徑不得開啟 research.db 或 admin.db；compose 層面學生容器不掛研究卷與管理庫
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, studentEnv, Tab } from './helpers.js';
import { loadStudentConfig } from '../src/core/config.js';
import { openResearchDb } from '../src/db/research.js';
import { openAdminDb } from '../src/db/admin.js';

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

test('學生服務的匯入圖不含研究庫、管理庫與 admin 模組', () => {
  for (const entry of ['src/student/main.js', 'scripts/gen-roster.js']) {
    const files = importGraph(path.join(ROOT, entry));
    assert.ok(!files.some(f => /research|db\/admin|src\/admin\//.test(f)), `${entry}: ${files.join(', ')}`);
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\/\/.*$/gm, '');
      assert.ok(!/research\.db|admin\.db|RESEARCH_DB|ADMIN_DB|researchDbPath|adminDbPath|openResearchDb|openAdminDb/.test(src), `${f} 提到研究或管理資料庫`);
    }
  }
});

test('學生服務設定不含研究庫或管理庫路徑', () => {
  process.env.RESEARCH_DB_PATH = '/should/not/leak/research.db';
  process.env.ADMIN_DB_PATH = '/should/not/leak/admin.db';
  try {
    const s = JSON.stringify(loadStudentConfig());
    assert.ok(!s.includes('research') && !s.includes('admin.db'));
  } finally { delete process.env.RESEARCH_DB_PATH; delete process.env.ADMIN_DB_PATH; }
});

test('執行期防護：STAT_TUTOR_SERVICE=student 時開啟研究庫或管理庫直接丟例外', () => {
  process.env.STAT_TUTOR_SERVICE = 'student';
  try {
    assert.throws(() => openResearchDb(':memory:'), /must not open research\.db/);
    assert.throws(() => openAdminDb(':memory:'), /must not open admin\.db/);
  } finally { delete process.env.STAT_TUTOR_SERVICE; }
});

test('學生服務跑完整流程後，資料目錄裡沒有研究庫或管理庫', async () => {
  const env = await studentEnv();
  const tab = await Tab.open(env);
  await tab.answer('在虛無假設為真時得到一樣極端資料的機率');
  const found = fs.readdirSync(env.dir, { recursive: true }).filter(f => /research|admin/.test(String(f)));
  assert.deepEqual(found, []);
});

// ── compose 檢查 ──
const yml = fs.readFileSync(path.join(ROOT, '..', 'deploy', 'docker-compose.yml'), 'utf8');
const block = name => {
  const m = yml.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|^[a-z]|(?![\\s\\S]))`, 'm'));
  assert.ok(m, `找不到服務 ${name}`);
  return m[1];
};

test('compose：不掛 docker socket、主機不開埠', () => {
  assert.ok(!/docker\.sock/.test(yml));
  assert.ok(!/^\s+ports:/m.test(yml), '正式 compose 不應發佈任何埠（入口是 tailscale serve）');
});

test('compose：student-api 不掛研究卷或管理庫，設定 STAT_TUTOR_SERVICE=student', () => {
  const stu = block('student-api');
  assert.ok(!/research|\/admin|ADMIN_DB/i.test(stu), 'student-api 區塊不應提到 research 或 admin 卷');
  assert.match(stu, /STAT_TUTOR_SERVICE:\s*student/);
  assert.match(block('admin'), /\/data\/research/);
  assert.match(block('admin'), /\/data\/admin/);
});

test('compose：兩個服務不同 UID、不同 sidecar 與 Docker 網路', () => {
  const stu = block('student-api'), adm = block('admin');
  const uid = b => b.match(/user:\s*"\$\{(\w+):-(\d+)\}:/);
  assert.notEqual(uid(stu)[1], uid(adm)[1]);
  assert.notEqual(uid(stu)[2], uid(adm)[2]);
  assert.match(stu, /network_mode:\s*service:ts-student/);
  assert.match(adm, /network_mode:\s*service:ts-admin/);
  assert.match(block('ts-student'), /networks:\s*\[student_net\]/);
  assert.match(block('ts-admin'), /networks:\s*\[admin_net\]/);
  assert.ok(!/admin_net/.test(block('ts-student')));
});

test('compose：記憶體上限合計不超過 1 GB（backup 與 restore 不會同時執行，只算一個）', () => {
  const mem = t => [...t.matchAll(/mem_limit:\s*(\d+)m/g)].reduce((a, m) => a + Number(m[1]), 0);
  const total = mem(yml) - mem(block('restore'));
  assert.ok(mem(block('restore')) > 0 && mem(block('restore')) <= mem(block('backup')));
  assert.ok(total <= 1024, `合計 ${total} MB`);
});

test('compose：部署維護鎖在資料目錄之外、唯讀掛進 student-api、admin、backup；服務要求資料已存在', () => {
  for (const svc of ['student-api', 'admin', 'backup']) {
    const b = block(svc);
    assert.match(b, /\$\{LOCK_ROOT:-[^}]+\}:\/lock:ro/, svc);
    assert.match(b, /MAINTENANCE_LOCK:\s*\/lock\/MAINTENANCE/, svc);
    assert.ok(!/DATA_ROOT[^\n]*:\/lock/.test(b), `${svc}：鎖不可在資料目錄內`);
  }
  for (const svc of ['student-api', 'admin']) assert.match(block(svc), /REQUIRE_DATA:\s*"true"/, svc);
});

test('compose：restore 服務不掛任何資料卷、不連網路', () => {
  const r = block('restore');
  assert.ok(!/\/data\b|DATA_ROOT/.test(r), 'restore 不應掛資料卷');
  assert.match(r, /network_mode:\s*none/);
  assert.match(r, /\/backups:ro/);
});

test('compose：預設 cookie Secure；.env.example 沒有秘密、預設假模型與合成資料', () => {
  assert.match(block('student-api'), /COOKIE_SECURE:\s*\$\{COOKIE_SECURE:-true\}/);
  const ex = fs.readFileSync(path.join(ROOT, '..', 'deploy', '.env.example'), 'utf8');
  for (const k of ['HASH_PEPPER', 'ANTHROPIC_API_KEY', 'TS_AUTHKEY_STUDENT', 'TS_AUTHKEY_ADMIN', 'BACKUP_PASSPHRASE']) {
    assert.match(ex, new RegExp(`^${k}=$`, 'm'), `${k} 應為空白`);
  }
  assert.match(ex, /^MODEL_PROVIDER=fake$/m);
  assert.match(ex, /^DATA_CLASSIFICATION=synthetic$/m);
  assert.match(ex, /^RESEARCH_ENABLED=false$/m);
});
