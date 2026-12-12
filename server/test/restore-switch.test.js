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
    up) exit 0 ;;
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
  return { base, data, restored, bin, log, lock: `${data}.MAINTENANCE` };
}

function run(s, extra = {}, args = [s.restored]) {
  const env = { ...process.env, DATA_ROOT: s.data, DOCKER: `${s.bin}/docker`, MV: `${s.bin}/mv`, FAKE_LOG: s.log,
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
  assert.match(r.out, /部署層維護鎖：.*保留/);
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
  assert.match(r.out, /已有部署層維護鎖/);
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
