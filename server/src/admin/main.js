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
import { opsLog } from '../core/log.js';
import { createAdminApp } from './app.js';

process.env.STAT_TUTOR_SERVICE = 'admin';
// 新建檔案（含 -wal、-shm）讓同群組可讀寫：student-api 與 admin 不同 UID、共用一個群組存取 tutor.db
process.umask(0o007);
const cfg = loadAdminConfig();
requirePepper(cfg);
const adb = openAdminDb(cfg.adminDbPath);
const rdb = openResearchDb(cfg.researchDbPath);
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
