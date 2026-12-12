// student-api：學生登入、作答。只開 tutor.db，絕不匯入 db/research.js 或 db/admin.js。
import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { serveStatic } from '@hono/node-server/serve-static';
import { TutorEngine } from '../core/engine.js';
import { studentLogin, getStudentSession, deleteStudentSession, cookieOptions, cookieName } from '../core/auth.js';
import { jsonOnlyWrites, securityHeaders, onError, readJson, limitBody } from '../core/http.js';
import { requestLogger, opsLog } from '../core/log.js';
import { maintenanceGate } from '../core/maintenance.js';

export function createStudentApp({ db, content, model, cfg, authProvider, offered, staticRoot }) {
  const engine = new TutorEngine({ db, content, model, cfg, offered });
  const COOKIE = cookieName(cfg, 'st_session');
  const app = new Hono();
  app.use('*', requestLogger('student'));
  app.use('*', securityHeaders);
  app.use('*', maintenanceGate(cfg.maintenanceLock ?? process.env.MAINTENANCE_LOCK, '/api/health'));   // 部署維護中：健康檢查以外一律 503
  app.use('/api/*', jsonOnlyWrites);
  app.use('/api/login', limitBody(2 * 1024));
  app.use('/api/*', limitBody(16 * 1024));
  app.onError(onError);

  app.get('/api/health', c => c.json({ ok: true }));

  app.post('/api/login', async c => {
    const body = await readJson(c);
    const r = studentLogin(db, authProvider, cfg.hashPepper, cfg.sessionTtlHours, body);
    if (!r) { opsLog({ evt: 'login', status: 401 }); return c.json({ error: 'login_failed' }, 401); }
    setCookie(c, COOKIE, r.token, cookieOptions(cfg));
    return c.json({ ok: true });
  });

  // 以下都需要學生登入
  const auth = async (c, next) => {
    const sid = getStudentSession(db, getCookie(c, COOKIE));
    if (!sid) return c.json({ error: 'unauthenticated' }, 401);
    c.set('studentId', sid);
    await next();
  };
  app.post('/api/logout', auth, c => {
    deleteStudentSession(db, getCookie(c, COOKIE));
    deleteCookie(c, COOKIE, { path: '/', secure: !!cfg.cookieSecure });
    return c.json({ ok: true });
  });
  app.get('/api/me', auth, c => c.json({ ok: true, offered: engine.offeredList() }));
  app.get('/api/sessions/current', auth, c => {
    const id = engine.latestSession(c.get('studentId'));
    return c.json({ session: id ? engine.view(id, c.get('studentId')) : null });
  });
  app.post('/api/sessions', auth, async c => {
    const { concept, mode } = await readJson(c);
    const id = engine.startSession(c.get('studentId'), String(concept || ''), String(mode || ''));
    return c.json({ session: engine.view(id, c.get('studentId')) });
  });
  app.get('/api/sessions/:id', auth, c => c.json({ session: engine.view(c.req.param('id'), c.get('studentId')) }));
  app.post('/api/sessions/:id/answer', auth, async c => {
    const body = await readJson(c);
    const r = await engine.submit(c.get('studentId'), c.req.param('id'), body || {});
    return c.json(r.body, r.status);
  });

  app.all('/api/*', c => c.json({ error: 'not_found' }, 404));
  if (staticRoot) app.use('/*', serveStatic({ root: staticRoot }));
  return { app, engine };
}
