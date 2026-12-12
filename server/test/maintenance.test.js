// 部署層維護鎖（資料目錄之外）：啟動拒絕、對外 503、資料缺少時拒絕啟動、首次初始化
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { ROOT, tmpDir, studentEnv, client, openDb } from './helpers.js';
import { issueDevToken } from '../src/core/auth.js';
import { openResearchDb } from '../src/db/research.js';
import { openAdminDb } from '../src/db/admin.js';
import { createAdminApp } from '../src/admin/app.js';
import { upsertStaff } from '../src/admin/staff.js';
import { assertDeployLockAllowsStart, MaintenanceError } from '../src/core/maintenance.js';

const node = (args, env) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args],
  { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 15000 });

test('部署維護鎖存在時，學生與管理入口除健康檢查外一律 503，不接受任何業務寫入；解鎖後立即恢復', async () => {
  const lock = path.join(tmpDir(), 'MAINTENANCE');
  const env = await studentEnv({ maintenanceLock: lock });
  const rdb = openResearchDb(path.join(env.dir, 'research', 'research.db'));
  const adb = openAdminDb(path.join(env.dir, 'admin', 'admin.db'));
  upsertStaff(adb, 't1', 'teacher', 'pw-t1-0123456789');
  const tro = openDb(env.cfg.tutorDbPath, { readOnly: true });
  const { app: admin } = createAdminApp({ adb, rdb, getTutorDb: () => tro, cfg: { ...env.cfg, role: 'admin', researchEnabled: true }, offered: [] });
  const counts = () => [
    env.db.prepare('SELECT COUNT(*) n FROM student_sessions').get().n,
    env.db.prepare('SELECT COUNT(*) n FROM sessions').get().n,
    adb.prepare('SELECT COUNT(*) n FROM staff_sessions').get().n,
    adb.prepare('SELECT COUNT(*) n FROM audit_log').get().n,
  ];
  const token = issueDevToken(env.db, 'FAKE001');
  fs.writeFileSync(lock, 'phase=health\nservices=allowed\n');   // 切換驗證階段：服務可啟動，但入口仍關閉
  const before = counts();
  const s = client(env.app), a = client(admin);
  assert.equal((await s.post('/api/login', { login: 'FAKE001', token })).status, 503);
  assert.equal((await s.post('/api/sessions', { concept: 'p', mode: 'pre' })).status, 503);
  assert.equal((await s.get('/')).status, 503);
  assert.equal((await a.post('/admin/api/login', { username: 't1', password: 'pw-t1-0123456789' })).status, 503);
  assert.equal((await a.get('/admin/api/progress')).status, 503);
  assert.equal((await s.get('/api/health')).status, 200);
  assert.equal((await a.get('/admin/api/health')).status, 200);
  assert.deepEqual(counts(), before, '維護中不應有任何業務寫入');
  fs.rmSync(lock);
  assert.equal((await s.post('/api/login', { login: 'FAKE001', token })).status, 200, '解鎖後立即恢復');
  assert.equal((await a.post('/admin/api/login', { username: 't1', password: 'pw-t1-0123456789' })).status, 200);
});

test('啟動檢查：部署維護鎖存在就拒絕，只有 services=allowed 才放行', () => {
  const lock = path.join(tmpDir(), 'MAINTENANCE');
  assert.doesNotThrow(() => assertDeployLockAllowsStart(lock));
  fs.writeFileSync(lock, 'phase=stop\n');
  assert.throws(() => assertDeployLockAllowsStart(lock), MaintenanceError);
  fs.writeFileSync(lock, 'phase=start\nservices=allowed\n');
  assert.doesNotThrow(() => assertDeployLockAllowsStart(lock));
});

test('兩個服務：部署維護鎖存在時拒絕啟動；REQUIRE_DATA 時資料庫不存在也拒絕（不建立空庫）', () => {
  const dir = tmpDir();
  const lock = path.join(tmpDir(), 'MAINTENANCE');
  fs.writeFileSync(lock, 'phase=rename-new\n');
  const env = { DATA_DIR: dir, CONTENT_DIR: path.join(ROOT, 'content.example'), HASH_PEPPER: 'maint-pepper-0123456789', STUDENT_PORT: '0', ADMIN_PORT: '0', MAINTENANCE_LOCK: lock };
  for (const entry of ['src/student/main.js', 'src/admin/main.js']) {
    let r = node([entry], env);
    assert.equal(r.status, 1, entry + r.stdout + r.stderr);
    assert.match(r.stdout, /"error":"maintenance"/);
    // 驗證階段放行，但資料卷是空的：拒絕啟動
    fs.writeFileSync(lock, 'phase=start\nservices=allowed\n');
    r = node([entry], { ...env, REQUIRE_DATA: 'true' });
    assert.equal(r.status, 1, entry + r.stdout + r.stderr);
    assert.match(r.stdout, /"error":"data_missing"/);
    fs.writeFileSync(lock, 'phase=rename-new\n');
  }
  assert.deepEqual(fs.readdirSync(dir), [], '不應建立任何資料庫');
});

test('init-db：全部不存在才建立；部分存在拒絕；部署維護鎖存在拒絕；全部存在不做事', () => {
  const dir = tmpDir();
  const files = { TUTOR_DB_PATH: path.join(dir, 'tutor', 'tutor.db'), RESEARCH_DB_PATH: path.join(dir, 'research', 'research.db'), ADMIN_DB_PATH: path.join(dir, 'admin', 'admin.db') };
  for (const f of Object.values(files)) fs.mkdirSync(path.dirname(f), { recursive: true });
  const lock = path.join(tmpDir(), 'MAINTENANCE');
  fs.writeFileSync(lock, 'phase=x\n');
  let r = node(['scripts/init-db.js'], { ...files, MAINTENANCE_LOCK: lock });
  assert.equal(r.status, 1); assert.match(r.stderr, /部署維護鎖/);
  fs.rmSync(lock);
  r = node(['scripts/init-db.js'], files);
  assert.equal(r.status, 0, r.stderr);
  for (const f of Object.values(files)) {
    const d = new DatabaseSync(f, { readOnly: true });
    assert.ok(d.prepare('PRAGMA user_version').get().user_version > 0); d.close();
  }
  r = node(['scripts/init-db.js'], files);
  assert.equal(r.status, 0); assert.match(r.stdout, /都已存在/);
  fs.rmSync(files.RESEARCH_DB_PATH);
  r = node(['scripts/init-db.js'], files);
  assert.equal(r.status, 1); assert.match(r.stderr, /部分/);
  assert.ok(!fs.existsSync(files.RESEARCH_DB_PATH));
});
