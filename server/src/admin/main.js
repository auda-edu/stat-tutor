// admin 進入點。單一實例（admin.db 租約），維護中拒絕啟動（部署層與應用層維護鎖）。REQUIRE_DATA=true 時三個庫都必須已存在。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { requirePepper } from '../core/config.js';
import { loadAdminConfig } from './config.js';
import { openDb, sqliteVersion } from '../db/sqlite.js';
import { openResearchDb } from '../db/research.js';
import { openAdminDb } from '../db/admin.js';
import { parseOffered } from '../core/content.js';
import { acquireLease, startHeartbeat, releaseLease } from '../core/lease.js';
import { assertNotInMaintenance, assertDeployLockAllowsStart, assertDataPresent } from '../core/maintenance.js';
import { opsLog } from '../core/log.js';
import { createAdminApp } from './app.js';

export const ADMIN_LEASE = 'admin';
process.env.STAT_TUTOR_SERVICE = 'admin';
process.umask(0o007);
const fail = (error, detail) => { opsLog({ evt: 'start', service: 'admin', error }); if (detail) console.error(detail); process.exit(1); };

const cfg = loadAdminConfig();
requirePepper(cfg);
try { assertDeployLockAllowsStart(); assertNotInMaintenance(cfg.tutorDbPath); } catch (e) { fail('maintenance', e.message); }
try { assertDataPresent([cfg.tutorDbPath, cfg.researchDbPath, cfg.adminDbPath]); } catch (e) { fail('data_missing', e.message); }
let adb, rdb;
try { adb = openAdminDb(cfg.adminDbPath); rdb = openResearchDb(cfg.researchDbPath); } catch (e) { fail('schema', e.message); }
let instanceId;
try { instanceId = acquireLease(adb, ADMIN_LEASE, { leaseMs: cfg.leaseMs }); } catch (e) { fail('lease_held', e.message); }
try { assertDeployLockAllowsStart(); assertNotInMaintenance(cfg.tutorDbPath); } catch (e) { releaseLease(adb, ADMIN_LEASE, instanceId); fail('maintenance', e.message); }
const hb = startHeartbeat(adb, ADMIN_LEASE, instanceId, cfg.leaseMs, {
  onLost: () => { opsLog({ evt: 'lease', service: 'admin', error: 'lease_lost' }); process.exit(1); },
  onBusy: () => opsLog({ evt: 'lease', service: 'admin', error: 'heartbeat_busy' }),
});
const stop = () => { clearInterval(hb); try { releaseLease(adb, ADMIN_LEASE, instanceId); } catch {} process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

// tutor.db 由 student-api 建立；admin 只用唯讀連線，資料庫還不存在時延後開啟
let tdb = null;
const getTutorDb = () => {
  if (!tdb && fs.existsSync(cfg.tutorDbPath)) tdb = openDb(cfg.tutorDbPath, { readOnly: true });
  return tdb;
};
const { app } = createAdminApp({
  adb, rdb, getTutorDb, cfg, offered: parseOffered(process.env.OFFERED),
  staticRoot: path.relative(process.cwd(), path.join(path.dirname(fileURLToPath(import.meta.url)), '../../public-admin')),
});
serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port }, () =>
  opsLog({ evt: 'start', service: 'admin', sqlite_version: sqliteVersion(adb) }));
