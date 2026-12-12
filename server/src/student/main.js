// student-api 進入點。設定裡沒有 research.db 路徑。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { loadStudentConfig, requirePepper } from '../core/config.js';
import { openTutorDb } from '../db/tutor.js';
import { sqliteVersion } from '../db/sqlite.js';
import { loadContent, parseOffered } from '../core/content.js';
import { createModel } from '../core/model.js';
import { createAuthProvider } from '../core/auth.js';
import { opsLog } from '../core/log.js';
import { createStudentApp } from './app.js';

process.env.STAT_TUTOR_SERVICE = 'student';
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
engine.recoverOnStartup();
serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port }, () =>
  opsLog({ evt: 'start', service: 'student', host: cfg.host, port: cfg.port, model: model.name, sqlite_version: sqliteVersion(db) }));
