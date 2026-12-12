// student-api 進入點。設定裡沒有 research.db／admin.db 路徑。
// 原型只允許單一實例（受控的單一容器）：同一交易內取得 tutor.db 租約並做啟動清理；另一個實例仍有心跳時拒絕啟動。
// 維護中拒絕啟動：取得租約前後各檢查一次部署層與應用層維護鎖。REQUIRE_DATA=true 時 tutor.db 必須已存在。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { loadStudentConfig, requirePepper } from '../core/config.js';
import { openTutorDb } from '../db/tutor.js';
import { sqliteVersion } from '../db/sqlite.js';
import { loadContent, parseOffered } from '../core/content.js';
import { createModel } from '../core/model.js';
import { createAuthProvider } from '../core/auth.js';
import { startHeartbeat, releaseLease } from '../core/lease.js';
import { assertNotInMaintenance, assertDeployLockAllowsStart, assertDataPresent } from '../core/maintenance.js';
import { LEASE_NAME } from '../core/engine.js';
import { opsLog } from '../core/log.js';
import { createStudentApp } from './app.js';

process.env.STAT_TUTOR_SERVICE = 'student';
// 新建檔案（含 -wal、-shm）讓同群組可讀寫：student-api 與 admin 不同 UID、共用一個群組存取 tutor.db
process.umask(0o007);
const fail = (error, detail) => { opsLog({ evt: 'start', service: 'student', error }); if (detail) console.error(detail); process.exit(1); };

const cfg = loadStudentConfig();
requirePepper(cfg);
try { assertDeployLockAllowsStart(); assertNotInMaintenance(cfg.tutorDbPath); } catch (e) { fail('maintenance', e.message); }
try { assertDataPresent([cfg.tutorDbPath]); } catch (e) { fail('data_missing', e.message); }
let db;
try { db = openTutorDb(cfg.tutorDbPath); } catch (e) { fail('schema', e.message); }
const content = await loadContent(cfg.contentDir);
const model = createModel(cfg);
const { app, engine } = createStudentApp({
  db, content, model, cfg,
  authProvider: createAuthProvider(cfg.authProvider, db),
  offered: parseOffered(process.env.OFFERED),
  staticRoot: path.relative(process.cwd(), path.join(path.dirname(fileURLToPath(import.meta.url)), '../../public')),
});

let instanceId;
try { ({ instanceId } = engine.startup({ leaseMs: cfg.leaseMs })); } catch (e) { fail('lease_held', e.message); }
try { assertDeployLockAllowsStart(); assertNotInMaintenance(cfg.tutorDbPath); } catch (e) { releaseLease(db, LEASE_NAME, instanceId); fail('maintenance', e.message); }
const hb = startHeartbeat(db, LEASE_NAME, instanceId, cfg.leaseMs, {
  onLost: () => { opsLog({ evt: 'lease', service: 'student', error: 'lease_lost' }); process.exit(1); },
  onBusy: () => opsLog({ evt: 'lease', service: 'student', error: 'heartbeat_busy' }),
});
const stop = () => { clearInterval(hb); try { releaseLease(db, LEASE_NAME, instanceId); } catch {} process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port }, () =>
  opsLog({ evt: 'start', service: 'student', model: model.name, sqlite_version: sqliteVersion(db) }));
