// 單一實例租約。原型只允許一個 student-api 實例：啟動時取得租約才做啟動復原，
// 若另一個實例的心跳仍新鮮就拒絕啟動，避免啟動復原把仍在執行的舊實例的 pending 判成中斷。
import { tx, uuid } from './util.js';

export class LeaseHeldError extends Error {}

export function acquireLease(db, name, { leaseMs = 30000, instanceId = uuid(), now = Date.now() } = {}) {
  return tx(db, () => {
    const cur = db.prepare('SELECT instance_id, heartbeat_at FROM instance_lease WHERE name = ?').get(name);
    if (cur && cur.instance_id !== instanceId && now - cur.heartbeat_at < leaseMs) {
      throw new LeaseHeldError(`另一個 ${name} 實例仍在執行（${Math.round((now - cur.heartbeat_at) / 1000)} 秒前有心跳）`);
    }
    db.prepare(`INSERT INTO instance_lease(name, instance_id, heartbeat_at) VALUES (?,?,?)
      ON CONFLICT(name) DO UPDATE SET instance_id = excluded.instance_id, heartbeat_at = excluded.heartbeat_at`).run(name, instanceId, now);
    return instanceId;
  });
}

export function heartbeat(db, name, instanceId) {
  const r = db.prepare('UPDATE instance_lease SET heartbeat_at = ? WHERE name = ? AND instance_id = ?').run(Date.now(), name, instanceId);
  if (r.changes !== 1) throw new LeaseHeldError('租約已被其他實例取得');
}

export function releaseLease(db, name, instanceId) {
  db.prepare('DELETE FROM instance_lease WHERE name = ? AND instance_id = ?').run(name, instanceId);
}

export function leaseIsFresh(db, name, leaseMs = 30000) {
  const cur = db.prepare('SELECT heartbeat_at FROM instance_lease WHERE name = ?').get(name);
  return !!cur && Date.now() - cur.heartbeat_at < leaseMs;
}
