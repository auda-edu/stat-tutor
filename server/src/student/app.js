// student-api：學生登入、作答。只開 tutor.db，絕不匯入 db/research.js。
import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { serveStatic } from '@hono/node-server/serve-static';
import { TutorEngine } from '../core/engine.js';
import { createAuthSession, getAuthSession, deleteAuthSession, studentForSub, cookieOptions } from '../core/auth.js';
import { jsonOnlyWrites, securityHeaders, onError, readJson } from '../core/http.js';
import { requestLogger, opsLog } from '../core/log.js';

export const STUDENT_COOKIE = 'st_session';

export function createStudentApp({ db, content, model, cfg, authProvider, offered, staticRoot }) {
  const engine = new TutorEngine({ db, content, model, cfg, offered });
  const app = new Hono();
  app.use('*', requestLogger('student'));
  app.use('*', securityHeaders);
  app.use('/api/*', jsonOnlyWrites);
  app.onError(onError);

  app.get('/api/health', c => c.json({ ok: true }));

  app.post('/api/login', async c => {
    const body = await readJson(c);
    const who = authProvider.authenticate(body);
    if (!who) { opsLog({ evt: 'login', status: 401 }); return c.json({ error: 'login_failed' }, 401); }
    const studentId = studentForSub(db, cfg.hashPepper, authProvider.id, who.sub);
    const token = createAuthSession(db, 'student', studentId, cfg.sessionTtlHours);
    setCookie(c, STUDENT_COOKIE, token, cookieOptions(cfg));
    return c.json({ ok: true });
  });

  // 以下都需要學生登入
  const auth = async (c, next) => {
    const sid = getAuthSession(db, getCookie(c, STUDENT_COOKIE), 'student');
    if (!sid) return c.json({ error: 'unauthenticated' }, 401);
    c.set('studentId', sid);
    await next();
  };
  app.post('/api/logout', auth, c => {
    deleteAuthSession(db, getCookie(c, STUDENT_COOKIE));
    deleteCookie(c, STUDENT_COOKIE, { path: '/' });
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
    const { request_id, text } = await readJson(c);
    const r = await engine.submit(c.get('studentId'), c.req.param('id'), request_id, text);
    return c.json(r.body, r.status);
  });

  app.all('/api/*', c => c.json({ error: 'not_found' }, 404));
  if (staticRoot) app.use('/*', serveStatic({ root: staticRoot }));
  return { app, engine };
}
