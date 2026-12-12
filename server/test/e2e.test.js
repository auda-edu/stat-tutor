// 程序內端到端：真的啟動 student-api 與 admin 兩個 node 程序（假模型、合成名單），跑 scripts/e2e-check.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { ROOT, tmpDir } from './helpers.js';

const freePort = () => new Promise(res => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
const NODE = [process.execPath, '--disable-warning=ExperimentalWarning'];

test('兩個服務程序端到端（假模型）', { timeout: 60000 }, async () => {
  const dir = tmpDir();
  const [sp, ap] = [await freePort(), await freePort()];
  const env = { ...process.env, DATA_DIR: dir, CONTENT_DIR: path.join(ROOT, 'content.example'), HASH_PEPPER: 'e2e-pepper-0123456789abcdef',
    MODEL_PROVIDER: 'fake', RESEARCH_ENABLED: 'true', STUDENT_PORT: String(sp), ADMIN_PORT: String(ap), COOKIE_SECURE: 'false' };
  const run = (args, extra = {}) => spawnSync(NODE[0], [...NODE.slice(1), ...args], { cwd: ROOT, env: { ...env, ...extra }, encoding: 'utf8' });
  const roster = path.join(dir, 'roster');
  // student-api 先啟動以建立 tutor.db；名單產生器寫入同一個 tutor.db
  const procs = [];
  const start = (file, port, health) => new Promise((res, rej) => {
    const p = spawn(NODE[0], [...NODE.slice(1), file], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(p);
    let log = ''; p.stdout.on('data', d => { log += d; }); p.stderr.on('data', d => { log += d; });
    p.on('exit', code => rej(new Error(`${file} exited ${code}: ${log}`)));
    const t0 = Date.now();
    const poll = async () => {
      try { if ((await fetch(`http://127.0.0.1:${port}${health}`)).ok) return res({ p, log: () => log }); } catch {}
      if (Date.now() - t0 > 15000) return rej(new Error('start timeout ' + log));
      setTimeout(poll, 100);
    };
    poll();
  });
  try {
    const stu = await start('src/student/main.js', sp, '/api/health');
    assert.equal(run(['scripts/gen-roster.js', '--out', roster]).status, 0);
    for (const [u, r] of [['teacher1', 'teacher'], ['ra1', 'ra']]) {
      const out = run(['scripts/create-staff.js', u, r], { STAFF_PASSWORD: `pw-${u}-0123456789` });
      assert.equal(out.status, 0, out.stderr);
      assert.ok(!out.stdout.includes(`pw-${u}`), '終端不應印出密碼');
    }
    const adm = await start('src/admin/main.js', ap, '/admin/api/health');
    // 第二個 student-api 實例因租約拒絕啟動
    const dup = spawnSync(NODE[0], [...NODE.slice(1), 'src/student/main.js'], { cwd: ROOT, env: { ...env, STUDENT_PORT: String(await freePort()) }, encoding: 'utf8', timeout: 15000 });
    assert.equal(dup.status, 1);
    assert.match(dup.stdout, /lease_held/);
    const chk = run(['scripts/e2e-check.js', '--roster', roster, '--student', `http://127.0.0.1:${sp}`, '--admin', `http://127.0.0.1:${ap}`],
      { E2E_TEACHER: 'teacher1:pw-teacher1-0123456789', E2E_RA: 'ra1:pw-ra1-0123456789' });
    assert.equal(chk.status, 0, chk.stdout + chk.stderr);
    assert.match(chk.stdout, /端到端檢查通過/);
    // 服務日誌：沒有作答原文、學號、密碼、實際路徑中的 id
    const logs = stu.log() + adm.log();
    for (const bad of ['110201001', '犯錯', '假模型', 'pw-teacher1', 'HASH_PEPPER', 'e2e-pepper']) assert.ok(!logs.includes(bad), `日誌含 ${bad}`);
    assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-/.test(logs), '日誌含 uuid');
    // 備份（合成資料，明文）→ 還原到新位置
    const bk = run(['scripts/backup.js', '--out', path.join(dir, 'backups')], { DATA_CLASSIFICATION: 'synthetic' });
    assert.equal(bk.status, 0, bk.stderr);
    const refused = run(['scripts/backup.js', '--out', path.join(dir, 'backups2')], { DATA_CLASSIFICATION: 'real', BACKUP_PASSPHRASE: '' });
    assert.equal(refused.status, 1);
  } finally {
    for (const p of procs) { p.removeAllListeners('exit'); p.kill(); }
  }
});
