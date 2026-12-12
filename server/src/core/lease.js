// 單一實例租約（tutor.db 給 student-api、admin.db 給 admin）。
// - 取得租約與啟動清理在同一個交易（onAcquired 在交易內執行）。
// - student-api 在每次預留與提交的交易內核對租約仍屬於自己（engine.js），租約被接手後舊實例無法寫入。
// - 心跳遇到 SQLITE_BUSY（寫入競爭）只記錄、下一拍再試；只有確定租約已被別人取得才回報失去。
import { tx, uuid } from './util.js';

export class LeaseHeldError extends Error {}
export class LeaseLostError extends Error {}

export function acquireLease(db, name, { leaseMs = 30000, instanceId = uuid(), now = Date.now(), onAcquired } = {}) {
  return tx(db, () => {
    const cur = db.prepare('SELECT instance_id, heartbeat_at FROM instance_lease WHERE name = ?').get(name);
    if (cur && cur.instance_id !== instanceId && now - cur.heartbeat_at < leaseMs) {
      throw new LeaseHeldError(`另一個 ${name} 實例仍在執行（${Math.round((now - cur.heartbeat_at) / 1000)} 秒前有心跳）`);
    }
    db.prepare(`INSERT INTO instance_lease(name, instance_id, heartbeat_at) VALUES (?,?,?)
      ON CONFLICT(name) DO UPDATE SET instance_id = excluded.instance_id, heartbeat_at = excluded.heartbeat_at`).run(name, instanceId, now);
    if (onAcquired) onAcquired();
    return instanceId;
  });
}

const isBusy = e => /SQLITE_BUSY|database is locked|SQLITE_LOCKED/i.test(String(e && (e.code || '') + ' ' + e.message));

// 回傳 'ok' | 'busy'；租約已被別人取得時丟 LeaseLostError
export function heartbeat(db, name, instanceId) {
  try {
    const r = db.prepare('UPDATE instance_lease SET heartbeat_at = ? WHERE name = ? AND instance_id = ?').run(Date.now(), name, instanceId);
    if (r.changes !== 1) throw new LeaseLostError('租約已被其他實例取得');
    return 'ok';
  } catch (e) {
    if (e instanceof LeaseLostError) throw e;
    if (isBusy(e)) return 'busy';
    throw e;
  }
}

export function ownsLease(db, name, instanceId) {
  const r = db.prepare('SELECT instance_id FROM instance_lease WHERE name = ?').get(name);
  return !!r && r.instance_id === instanceId;
}

export function releaseLease(db, name, instanceId) {
  db.prepare('DELETE FROM instance_lease WHERE name = ? AND instance_id = ?').run(name, instanceId);
}

// 啟動心跳；確定失去租約時呼叫 onLost
export function startHeartbeat(db, name, instanceId, leaseMs, { onLost, onBusy } = {}) {
  const h = setInterval(() => {
    try { if (heartbeat(db, name, instanceId) === 'busy' && onBusy) onBusy(); }
    catch (e) { clearInterval(h); onLost(e); }
  }, Math.max(1000, Math.floor(leaseMs / 3)));
  h.unref?.();
  return h;
}
