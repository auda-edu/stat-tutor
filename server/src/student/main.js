// student-api 進入點。設定裡沒有 research.db／admin.db 路徑。
// 原型只允許單一實例：先取得 tutor.db 內的租約，才做啟動復原；另一個實例仍有心跳時拒絕啟動。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { loadStudentConfig, requirePepper } from '../core/config.js';
import { openTutorDb } from '../db/tutor.js';
import { sqliteVersion } from '../db/sqlite.js';
import { loadContent, parseOffered } from '../core/content.js';
import { createModel } from '../core/model.js';
import { createAuthProvider } from '../core/auth.js';
import { acquireLease, heartbeat, releaseLease } from '../core/lease.js';
import { opsLog } from '../core/log.js';
import { createStudentApp } from './app.js';

process.env.STAT_TUTOR_SERVICE = 'student';
// 新建檔案（含 -wal、-shm）讓同群組可讀寫：student-api 與 admin 不同 UID、共用一個群組存取 tutor.db
process.umask(0o007);
const cfg = loadStudentConfig();
requirePepper(cfg);
const db = openTutorDb(cfg.tutorDbPath);
const content = await loadContent(cfg.contentDir);
const model = createModel(cfg);
const { app, engine } = createStudentApp({
  db, content, model, cfg,
  authProvider: createAuthProvider(cfg.authProvider, db),
  offered: parseOffered(process.env.OFFERED),
  staticRoot: path.relative(process.cwd(), path.join(path.dirname(fileURLToPath(import.meta.url)), '../../public')),
});

const LEASE = 'student-api';
let instanceId;
try { instanceId = acquireLease(db, LEASE, { leaseMs: cfg.leaseMs }); }
catch (e) { opsLog({ evt: 'start', service: 'student', error: 'lease_held' }); process.exit(1); }
engine.recoverOnStartup();
const hb = setInterval(() => {
  try { heartbeat(db, LEASE, instanceId); }
  catch { opsLog({ evt: 'lease', service: 'student', error: 'lease_lost' }); process.exit(1); }
}, Math.max(1000, Math.floor(cfg.leaseMs / 3)));
const stop = () => { clearInterval(hb); try { releaseLease(db, LEASE, instanceId); } catch {} process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port }, () =>
  opsLog({ evt: 'start', service: 'student', model: model.name, sqlite_version: sqliteVersion(db) }));
