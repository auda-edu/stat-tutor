import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { requirePepper } from '../core/config.js';
import { loadAdminConfig } from './config.js';
import { openTutorDb } from '../db/tutor.js';
import { openResearchDb } from '../db/research.js';
import { sqliteVersion } from '../db/sqlite.js';
import { parseOffered } from '../core/content.js';
import { opsLog } from '../core/log.js';
import { createAdminApp } from './app.js';

process.env.STAT_TUTOR_SERVICE = 'admin';
const cfg = loadAdminConfig();
requirePepper(cfg);
const db = openTutorDb(cfg.tutorDbPath);
const rdb = openResearchDb(cfg.researchDbPath);
const { app } = createAdminApp({
  db, rdb, cfg, offered: parseOffered(process.env.OFFERED),
  staticRoot: path.relative(process.cwd(), path.join(path.dirname(fileURLToPath(import.meta.url)), '../../public-admin')),
});
serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port }, () =>
  opsLog({ evt: 'start', service: 'admin', host: cfg.host, port: cfg.port, sqlite_version: sqliteVersion(db) }));
