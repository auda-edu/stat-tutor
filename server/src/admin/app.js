// admin：教師與研究助理介面（只綁 Tailscale 介面；應用層再做帳號與角色驗證）。
//
// 資料出口 × 角色 × 解鎖前後（test/roles.test.js 逐格測試）：
//   出口                         teacher(前/後)   ra(前/後)
//   GET  /admin/api/progress      ✓ / ✓          ✓ / ✓     全班完成數（只有全班層級的彙總）
//   GET  /admin/api/unlock        ✓ / ✓          ✓ / ✓     只有是否解鎖
//   POST /admin/api/unlock        ✗ / ✗          ✓ / ✓     記錄操作者、證據、時間
//   GET  /admin/api/consent       ✗ / ✗          ✓ / ✓     同意狀態
//   POST /admin/api/consent       ✗ / ✗          ✓ / ✓
//   POST /admin/api/codes         ✗ / ✗          ✓ / ✓     代碼對照只能匯入，沒有匯出
//   GET  /admin/api/codes/summary ✗ / ✗          ✓ / ✓     只有筆數
//   GET  /admin/api/export        ✗ / ✓          ✗ / ✓     代碼化逐字稿與評分（只含已同意者；另需 RESEARCH_ENABLED）
//   GET  /admin/api/audit         ✗ / ✗          ✓ / ✓
import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { serveStatic } from '@hono/node-server/serve-static';
import { createAuthSession, getAuthSession, deleteAuthSession, cookieOptions } from '../core/auth.js';
import { jsonOnlyWrites, securityHeaders, onError, readJson } from '../core/http.js';
import { requestLogger } from '../core/log.js';
import { isUnlocked } from '../db/research.js';
import { audit } from '../db/tutor.js';
import { HttpError } from '../core/engine.js';
import { verifyPassword, subHash, iso, tx } from '../core/util.js';

export const ADMIN_COOKIE = 'st_admin';

export function createAdminApp({ db, rdb, cfg, offered, staticRoot }) {
  const app = new Hono();
  app.use('*', requestLogger('admin'));
  app.use('*', securityHeaders);
  app.use('/admin/api/*', jsonOnlyWrites);
  app.onError(onError);

  app.get('/admin/api/health', c => c.json({ ok: true }));

  app.post('/admin/api/login', async c => {
    const { username, password } = await readJson(c);
    const s = db.prepare('SELECT staff_id, username, role, password_hash, disabled FROM staff WHERE username = ?').get(String(username || ''));
    if (!s || s.disabled || !verifyPassword(String(password || ''), s.password_hash)) {
      audit(db, String(username || '?').slice(0, 64), 'login_failed');
      return c.json({ error: 'login_failed' }, 401);
    }
    setCookie(c, ADMIN_COOKIE, createAuthSession(db, 'staff', s.staff_id, cfg.sessionTtlHours), cookieOptions(cfg));
    audit(db, s.username, 'login');
    return c.json({ ok: true, role: s.role });
  });

  const auth = async (c, next) => {
    const id = getAuthSession(db, getCookie(c, ADMIN_COOKIE), 'staff');
    const s = id && db.prepare('SELECT staff_id, username, role, disabled FROM staff WHERE staff_id = ?').get(id);
    if (!s || s.disabled) return c.json({ error: 'unauthenticated' }, 401);
    c.set('staff', s);
    await next();
  };
  const role = (...roles) => async (c, next) => {
    if (!roles.includes(c.get('staff').role)) return c.json({ error: 'forbidden' }, 403);
    await next();
  };
  const unlocked = () => isUnlocked(rdb, cfg.courseId);
  const actor = c => c.get('staff').username;

  app.use('/admin/api/*', async (c, next) => (c.req.path === '/admin/api/login' || c.req.path === '/admin/api/health') ? next() : auth(c, next));

  app.post('/admin/api/logout', c => {
    deleteAuthSession(db, getCookie(c, ADMIN_COOKIE));
    deleteCookie(c, ADMIN_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });
  app.get('/admin/api/me', c => c.json({ username: actor(c), role: c.get('staff').role, unlocked: unlocked() }));

  app.get('/admin/api/progress', role('teacher', 'ra'), c => {
    const total = db.prepare('SELECT COUNT(*) n FROM students').get().n;
    const items = (offered || []).map(o => ({
      concept: o.concept, mode: o.mode,
      completed_students: db.prepare("SELECT COUNT(DISTINCT student_id) n FROM sessions WHERE concept_id = ? AND mode = ? AND state = 'done'").get(o.concept, o.mode).n,
    }));
    return c.json({ students_logged_in: total, items });
  });

  app.get('/admin/api/unlock', role('teacher', 'ra'), c => c.json({ course_id: cfg.courseId, unlocked: unlocked() }));
  app.post('/admin/api/unlock', role('ra'), async c => {
    const { evidence } = await readJson(c);
    if (typeof evidence !== 'string' || evidence.trim().length < 5) return c.json({ error: 'evidence_required' }, 400);
    rdb.prepare('INSERT INTO unlock_events(course_id, actor, evidence, at) VALUES (?,?,?,?)').run(cfg.courseId, actor(c), evidence.trim().slice(0, 2000), iso());
    audit(db, actor(c), 'unlock', cfg.courseId);
    return c.json({ ok: true, unlocked: true });
  });

  app.get('/admin/api/consent', role('ra'), c => {
    audit(db, actor(c), 'consent_view');
    return c.json({ consent: rdb.prepare('SELECT student_number, status, signed_at, withdrawn_at, updated_at FROM consent ORDER BY student_number').all() });
  });
  app.post('/admin/api/consent', role('ra'), async c => {
    const { records } = await readJson(c);
    if (!Array.isArray(records)) return c.json({ error: 'bad_request' }, 400);
    const up = rdb.prepare(`INSERT INTO consent(student_number, status, signed_at, withdrawn_at, updated_by, updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(student_number) DO UPDATE SET status = excluded.status, signed_at = COALESCE(excluded.signed_at, consent.signed_at),
      withdrawn_at = excluded.withdrawn_at, updated_by = excluded.updated_by, updated_at = excluded.updated_at`);
    tx(rdb, () => {
      for (const r of records) {
        if (!['consented', 'declined', 'withdrawn'].includes(r.status) || !r.student_number) throw new HttpError(400, 'bad_record');
        up.run(String(r.student_number), r.status, r.signed_at || null, r.status === 'withdrawn' ? (r.withdrawn_at || iso()) : null, actor(c), iso());
      }
    });
    audit(db, actor(c), 'consent_import', String(records.length));
    return c.json({ ok: true, count: records.length });
  });

  app.post('/admin/api/codes', role('ra'), async c => {
    const { records } = await readJson(c);
    if (!Array.isArray(records)) return c.json({ error: 'bad_request' }, 400);
    const up = rdb.prepare('INSERT INTO codes(student_number, research_code, created_at) VALUES (?,?,?) ON CONFLICT(student_number) DO UPDATE SET research_code = excluded.research_code');
    tx(rdb, () => { for (const r of records) up.run(String(r.student_number), String(r.research_code), iso()); });
    audit(db, actor(c), 'codes_import', String(records.length));
    return c.json({ ok: true, count: records.length });
  });
  app.get('/admin/api/codes/summary', role('ra'), c => c.json({ count: rdb.prepare('SELECT COUNT(*) n FROM codes').get().n }));

  app.get('/admin/api/export', role('teacher', 'ra'), c => {
    if (!unlocked()) return c.json({ error: 'locked' }, 403);
    if (!cfg.researchEnabled) return c.json({ error: 'research_disabled' }, 403);
    const people = rdb.prepare(`SELECT c.student_number, c.research_code FROM codes c JOIN consent s ON s.student_number = c.student_number
      WHERE s.status = 'consented' ORDER BY c.research_code`).all();
    const sessQ = db.prepare(`SELECT s.session_id, s.concept_id, s.mode, s.content_version, s.feedback_type_assigned, s.feedback_type_used,
      s.prompt_version, s.model, s.state, s.rounds, s.started_at, s.ended_at FROM sessions s JOIN students st ON st.student_id = s.student_id
      WHERE st.portal_sub_hash = ? ORDER BY s.started_at`);
    const turnQ = db.prepare('SELECT seq, role, text, created_at FROM turns WHERE session_id = ? ORDER BY seq');
    const gradeQ = db.prepare('SELECT grader, score, label, justification, misconceptions, key_points_met, rubric_version, prompt_version, model, created_at FROM grades WHERE session_id = ?');
    const rows = [];
    for (const p of people) {
      for (const s of sessQ.all(subHash(cfg.hashPepper, cfg.authProvider, p.student_number))) {
        const { session_id, ...rest } = s;
        rows.push({ research_code: p.research_code, ...rest, turns: turnQ.all(session_id),
          grades: gradeQ.all(session_id).map(g => ({ ...g, misconceptions: JSON.parse(g.misconceptions || '[]'), key_points_met: JSON.parse(g.key_points_met || '[]') })) });
      }
    }
    audit(db, actor(c), 'export', String(rows.length));
    return c.json({ course_id: cfg.courseId, exported_at: iso(), sessions: rows });
  });

  app.get('/admin/api/audit', role('ra'), c => c.json({ audit: db.prepare('SELECT actor, action, target, at FROM audit_log ORDER BY id DESC LIMIT 500').all() }));

  app.all('/admin/api/*', c => c.json({ error: 'not_found' }, 404));
  if (staticRoot) app.use('/*', serveStatic({ root: staticRoot }));
  return { app };
}
