// deploy/restore-switch.sh：以替身 docker／mv 測各種失敗情境都保留維護鎖並回報正確狀態。
// （實際 compose 的「容器仍在執行」與成功路徑另在 CI 容器 job 測。）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpDir } from './helpers.js';

const SCRIPT = path.join(ROOT, '..', 'deploy', 'restore-switch.sh');
const BASH = process.platform === 'win32'
  ? ['C:/Program Files/Git/bin/bash.exe', 'C:/Program Files/Git/usr/bin/bash.exe'].find(p => fs.existsSync(p))
  : '/bin/bash';
const skip = !BASH && '找不到 bash';
const fwd = p => p.replace(/\\/g, '/');

const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_LOG"
if [ "$1" = compose ]; then
  shift
  while [ "\${1:-}" = -f ]; do shift 2; done
  cmd=$1; shift
  case $cmd in
    stop) exit "\${FAKE_STOP_RC:-0}" ;;
    ps) [ -n "\${FAKE_PS_FAIL:-}" ] && exit 1
        [ -n "\${FAKE_NO_CONTAINER:-}" ] && exit 0
        for a in "$@"; do case $a in -*) ;; *) echo "id-$a" ;; esac; done; exit 0 ;;
    up) [ -n "\${FAKE_LOCK:-}" ] && { echo "[lock at up]"; cat "$FAKE_LOCK" 2>/dev/null; } >> "$FAKE_LOG"; exit 0 ;;
    exec) case "$*" in
            *wget*) [ -n "\${FAKE_HEALTH_FAIL:-}" ] && exit 1; exit 0 ;;
            *write-probe*) [ -n "\${FAKE_PROBE_FAIL:-}" ] && exit 1; echo '{"write_probe":"ok"}'; exit 0 ;;
          esac; exit 0 ;;
  esac
  exit 0
fi
case $1 in
  ps) [ -n "\${FAKE_BACKUP_RUNNING:-}" ] && echo backup-1; exit 0 ;;
  inspect) for id; do :; done
           if [ "$id" = "id-\${FAKE_RUNNING:-}" ]; then echo running; else echo exited; fi; exit 0 ;;
esac
exit 0
`;
const FAKE_MV = `#!/usr/bin/env bash
src=""; for a in "$@"; do case $a in -*) ;; *) [ -z "$src" ] && src=$a ;; esac; done
if [ -n "\${FAKE_MV_FAIL_SRC:-}" ] && [ "$src" = "$FAKE_MV_FAIL_SRC" ]; then echo "mv: 模擬失敗" >&2; exit 1; fi
exec mv "$@"
`;

function setup() {
  const base = fwd(tmpDir());
  const data = `${base}/data`, restored = `${base}/restore/restored-1`;
  for (const d of ['tutor', 'research', 'admin']) {
    fs.mkdirSync(`${data}/${d}`, { recursive: true });
    fs.writeFileSync(`${data}/${d}/${d}.db`, 'OLD');
    fs.mkdirSync(`${restored}/${d}`, { recursive: true });
    fs.writeFileSync(`${restored}/${d}/${d}.db`, 'NEW');
  }
  fs.writeFileSync(`${restored}/RESTORED.json`, JSON.stringify({ snapshot: 'snapshot-test', verified: true }));
  const bin = `${base}/bin`;
  fs.mkdirSync(bin);
  fs.writeFileSync(`${bin}/docker`, FAKE_DOCKER, { mode: 0o755 });
  fs.writeFileSync(`${bin}/mv`, FAKE_MV, { mode: 0o755 });
  const log = `${base}/docker.log`;
  fs.writeFileSync(log, '');
  const lockRoot = `${base}/lock`;
  fs.mkdirSync(lockRoot);
  return { base, data, restored, bin, log, lockRoot, lock: `${lockRoot}/MAINTENANCE` };
}

function run(s, extra = {}, args = [s.restored]) {
  const env = { ...process.env, DATA_ROOT: s.data, LOCK_ROOT: s.lockRoot, DOCKER: `${s.bin}/docker`, MV: `${s.bin}/mv`, FAKE_LOG: s.log, FAKE_LOCK: s.lock,
    HEALTH_TRIES: '2', HEALTH_SLEEP: '0', ...extra };
  const r = spawnSync(BASH, [fwd(SCRIPT), ...args], { env, encoding: 'utf8', timeout: 30000 });
  return { ...r, out: r.stdout + r.stderr, calls: fs.readFileSync(s.log, 'utf8') };
}
const read = f => fs.readFileSync(f, 'utf8');
const before = s => fs.readdirSync(path.dirname(s.data)).filter(x => x.startsWith('data.before-')).map(x => `${path.dirname(s.data)}/${x}`);

// 資料目錄沒有換過：DATA_ROOT 還是舊資料、還原目錄原封不動
function assertNotSwitched(s) {
  assert.equal(read(`${s.data}/tutor/tutor.db`), 'OLD');
  assert.equal(read(`${s.restored}/tutor/tutor.db`), 'NEW');
  assert.deepEqual(before(s), []);
}

test('成功：容器都已 exited → 換目錄、啟動、健康檢查、寫入探測都通過才解除維護鎖', { skip }, () => {
  const s = setup();
  const r = run(s);
  assert.equal(r.status, 0, r.out);
  assert.ok(!fs.existsSync(s.lock), '成功後應解除部署層維護鎖');
  assert.equal(read(`${s.data}/tutor/tutor.db`), 'NEW');
  assert.ok(fs.existsSync(`${s.data}/RESTORED.json`));
  assert.ok(!fs.existsSync(s.restored));
  const [old] = before(s);
  assert.ok(old, '舊目錄應保留');
  assert.equal(read(`${old}/tutor/tutor.db`), 'OLD');
  assert.ok(fs.existsSync(`${old}/tutor/MAINTENANCE`), '舊資料應帶應用層維護鎖，不會被誤啟動');
  assert.ok(!fs.existsSync(`${s.data}/tutor/MAINTENANCE`), '新資料不應有維護鎖');
  // 順序：stop → 確認狀態 → up → 健康檢查 → 寫入探測
  const order = ['compose stop', 'compose ps -a -q student-api', 'inspect', 'compose up -d', 'wget', 'write-probe'].map(k => r.calls.indexOf(k));
  assert.ok(order.every((x, i) => x >= 0 && (i === 0 || x > order[i - 1])), r.calls);
  assert.match(r.out, /切換完成/);
  // 啟動時維護鎖仍在（入口 503），只多了 services=allowed
  assert.match(r.calls, /\[lock at up\][\s\S]*phase=start[\s\S]*services=allowed/);
  assert.ok(!fs.existsSync(`${s.lockRoot}/ops.lock.d`), '互斥鎖應釋放');
});

test('容器仍在執行（stop 後 admin 仍是 running）：中止、保留維護鎖、不換目錄', { skip }, () => {
  const s = setup();
  const r = run(s, { FAKE_RUNNING: 'admin' });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /admin 的狀態是 'running'/);
  assert.ok(fs.existsSync(s.lock));
  assert.match(read(s.lock), /phase=verify-stopped/);
  assert.ok(fs.existsSync(`${s.data}/tutor/MAINTENANCE`), '應用層維護鎖保留，服務無法啟動');
  assertNotSwitched(s);
  assert.match(r.out, /停在：verify-stopped/);
  assert.match(r.out, /部署維護鎖：.*保留/);
  assert.doesNotMatch(r.calls, /compose up/);
});

for (const [name, extra, msg] of [
  ['docker compose ps 失敗', { FAKE_PS_FAIL: '1' }, /狀態不明/],
  ['找不到容器', { FAKE_NO_CONTAINER: '1' }, /找不到 student-api 的容器（狀態不明）/],
  ['docker compose stop 失敗', { FAKE_STOP_RC: '1' }, /stop 失敗/],
  ['備份正在執行', { FAKE_BACKUP_RUNNING: '1' }, /備份正在執行/],
]) {
  test(`狀態不明或不可切換（${name}）：中止並保留維護鎖`, { skip }, () => {
    const s = setup();
    const r = run(s, extra);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, msg);
    assert.ok(fs.existsSync(s.lock));
    assertNotSwitched(s);
    assert.doesNotMatch(r.calls, /compose up/);
  });
}

test('rename 失敗（舊資料已移開、還原目錄換不上去）：保留維護鎖，列出兩個目錄與人工復原指令', { skip }, () => {
  const s = setup();
  const r = run(s, { FAKE_MV_FAIL_SRC: s.restored });
  assert.equal(r.status, 1, r.out);
  assert.ok(fs.existsSync(s.lock));
  assert.match(read(s.lock), /phase=rename-new/);
  assert.ok(!fs.existsSync(s.data), 'DATA_ROOT 此時不存在');
  const [old] = before(s);
  assert.equal(read(`${old}/tutor/tutor.db`), 'OLD');
  assert.equal(read(`${s.restored}/tutor/tutor.db`), 'NEW');
  assert.match(r.out, /DATA_ROOT .*：不存在/);
  assert.ok(r.out.includes(`${old}：存在`), r.out);
  assert.ok(r.out.includes(`mv '${old}' '${s.data}'`), '應印出回到還原前的指令');
  assert.doesNotMatch(r.calls, /compose up/);
});

test('rename 舊目錄失敗：資料目錄沒換、保留維護鎖', { skip }, () => {
  const s = setup();
  const r = run(s, { FAKE_MV_FAIL_SRC: s.data });
  assert.equal(r.status, 1, r.out);
  assert.ok(fs.existsSync(s.lock));
  assertNotSwitched(s);
});

for (const [name, extra, phase] of [['健康檢查失敗', { FAKE_HEALTH_FAIL: '1' }, 'health'], ['寫入探測失敗', { FAKE_PROBE_FAIL: '1' }, 'write-probe']]) {
  test(`啟動後${name}：停止服務、保留維護鎖、回報兩個目錄`, { skip }, () => {
    const s = setup();
    const r = run(s, extra);
    assert.equal(r.status, 1, r.out);
    assert.ok(fs.existsSync(s.lock));
    assert.match(read(s.lock), new RegExp(`phase=${phase}`));
    assert.doesNotMatch(read(s.lock), /services=allowed/, '失敗後應收回啟動許可');
    assert.ok(!fs.existsSync(`${s.lockRoot}/ops.lock.d`), '互斥鎖應釋放（維護鎖保留）');
    assert.match(r.out, new RegExp(`停在：${phase}`));
    assert.equal(read(`${s.data}/tutor/tutor.db`), 'NEW');
    const [old] = before(s);
    assert.equal(read(`${old}/tutor/tutor.db`), 'OLD');
    // up 之後有再 stop
    assert.ok(r.calls.lastIndexOf('compose stop') > r.calls.indexOf('compose up'), r.calls);
    assert.ok(r.out.includes(`mv '${s.data}' '${s.restored}' && mv '${old}' '${s.data}'`), r.out);
  });
}

test('預檢失敗不做任何變動：已有維護鎖、不是驗證完成的還原目錄', { skip }, () => {
  const s = setup();
  fs.writeFileSync(s.lock, 'phase=rename-new\n');
  let r = run(s);
  assert.equal(r.status, 1);
  assert.match(r.out, /已有部署維護鎖/);
  assert.equal(read(s.lock), 'phase=rename-new\n', '別人的維護鎖不能被改');
  assert.ok(!fs.existsSync(`${s.data}/tutor/MAINTENANCE`));
  assertNotSwitched(s);
  assert.doesNotMatch(r.calls, /compose (stop|up|exec)/, '預檢失敗不應改變容器狀態');
  fs.rmSync(s.lock);

  fs.rmSync(`${s.restored}/RESTORED.json`);
  r = run(s);
  assert.equal(r.status, 1);
  assert.match(r.out, /沒有 RESTORED.json/);
  assert.ok(!fs.existsSync(s.lock));
  assertNotSwitched(s);
});

// ── up.sh、排程備份與互斥鎖 ──
const runDeploy = (s, script, args = [], extra = {}) => {
  const env = { ...process.env, DATA_ROOT: s.data, LOCK_ROOT: s.lockRoot, DOCKER_COMPOSE: `${s.bin}/docker compose`, FAKE_LOG: s.log, ...extra };
  const r = spawnSync(BASH, [fwd(path.join(ROOT, '..', 'deploy', script)), ...args], { env, encoding: 'utf8', timeout: 30000 });
  return { ...r, out: r.stdout + r.stderr, calls: fs.readFileSync(s.log, 'utf8') };
};

test('up.sh：部署維護鎖存在（切換中或未完成）時拒絕，不呼叫 compose up；排程備份也略過', { skip }, () => {
  const s = setup();
  fs.writeFileSync(s.lock, 'phase=health\nservices=allowed\n');
  let r = runDeploy(s, 'up.sh');
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /拒絕啟動：還原切換進行中或未完成/);
  assert.doesNotMatch(r.calls, /compose up/);
  r = runDeploy(s, 'backup-cron.sh');
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /略過備份/);
  assert.doesNotMatch(r.calls, /run/);
  assert.ok(!fs.existsSync(`${s.lockRoot}/ops.lock.d`));
  fs.rmSync(s.lock);
  r = runDeploy(s, 'up.sh', ['--init']);
  assert.equal(r.status, 0, r.out);
  assert.match(r.calls, /run --rm -T backup node .*init-db\.js[\s\S]*compose up -d/);
});

const DEPLOY = fwd(path.join(ROOT, '..', 'deploy'));
// 非同步執行一段載入 ops-lock.sh 的 bash；回傳 { code, out }
const bashAsync = async (script, env) => {
  const { spawn } = await import('node:child_process');
  return new Promise(res => {
    const p = spawn(BASH, ['-c', `cd '${DEPLOY}' && . ./ops-lock.sh && ${script}`], { env: { ...process.env, ...env } });
    let out = ''; p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
    p.on('exit', code => res({ code, out }));
  });
};

test('互斥鎖：另一個部署操作進行中時 up.sh 與還原切換都拒絕', { skip }, async () => {
  const s = setup();
  const { spawn } = await import('node:child_process');
  const holder = spawn(BASH, ['-c', `cd '${DEPLOY}' && . ./ops-lock.sh && ops_acquire test-holder && echo held && sleep 20`],
    { env: { ...process.env, LOCK_ROOT: s.lockRoot } });
  await new Promise((res, rej) => { holder.stdout.on('data', d => String(d).includes('held') && res()); holder.once('exit', () => rej(new Error('holder exited'))); });
  try {
    let r = runDeploy(s, 'up.sh');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /另一個部署操作正在進行[\s\S]*op=test-holder/);
    assert.doesNotMatch(r.out, /token=/, '不印出 token');
    r = run(s);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /互斥鎖/);
    assert.ok(!fs.existsSync(s.lock), '取不到互斥鎖時不應建立維護鎖');
    assertNotSwitched(s);
    assert.ok(fs.existsSync(`${s.lockRoot}/ops.lock.d/owner`), '被拒的程序離開時不應釋放別人的鎖');
  } finally {
    const exited = new Promise(res => holder.once('exit', res));
    holder.kill();
    await exited;
  }
});

test('殘留鎖：不自動清除；兩個並行呼叫都被拒，鎖原封不動並印出持有者與人工處理步驟', { skip }, async () => {
  const s = setup();
  const ops = `${s.lockRoot}/ops.lock.d`;
  fs.mkdirSync(ops);
  const owner = 'token=stale-token\npid=999999\nop=up\nat=2026-12-01T00:00:00Z\n';
  fs.writeFileSync(`${ops}/owner`, owner);
  const env = { LOCK_ROOT: s.lockRoot };
  const rs = await Promise.all([1, 2].map(() => bashAsync('ops_acquire t && echo GOT', env)));
  for (const r of rs) {
    assert.notEqual(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /GOT/);
    assert.match(r.out, /pid=999999/); assert.match(r.out, /op=up/); assert.match(r.out, /at=2026-12-01T00:00:00Z/);
    assert.match(r.out, /手動移除殘留的操作鎖/);
  }
  assert.equal(fs.readFileSync(`${ops}/owner`, 'utf8'), owner, '殘留鎖不可被改動或接管');
  const r = runDeploy(s, 'up.sh');
  assert.equal(r.status, 1, r.out);
  assert.doesNotMatch(r.calls, /compose up/);
});

test('無鎖時並行呼叫最多一個進入；釋放只刪自己的鎖（token 不符就不動並警告）', { skip }, async () => {
  const s = setup();
  const env = { LOCK_ROOT: s.lockRoot };
  const ops = `${s.lockRoot}/ops.lock.d`;
  for (let round = 0; round < 3; round++) {
    const rs = await Promise.all(Array.from({ length: 6 }, () => bashAsync('ops_acquire race && echo GOT && sleep 3', env)));
    const got = rs.filter(r => /GOT/.test(r.out)).length;
    assert.equal(got, 1, rs.map(r => r.out).join('\n---\n'));
    assert.ok(!fs.existsSync(ops), '持有者結束後鎖應釋放');
  }
  // 持有者的鎖被換成別人的（例如人工移除後他人取得）：原持有者離開時不刪除，並警告
  const r = await bashAsync(`ops_acquire a && printf 'token=other\\npid=1\\nop=b\\n' > "$OPS/owner" && echo swapped`, env);
  assert.match(r.out, /swapped/);
  assert.match(r.out, /token 與本程序不符/);
  assert.equal(fs.readFileSync(`${ops}/owner`, 'utf8'), 'token=other\npid=1\nop=b\n');
  // 沒持有鎖的程序呼叫 ops_release 也不會刪除
  const r2 = await bashAsync('ops_release; echo done', env);
  assert.match(r2.out, /done/);
  assert.ok(fs.existsSync(`${ops}/owner`));
});
