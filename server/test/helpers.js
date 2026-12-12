import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openTutorDb } from '../src/db/tutor.js';
import { loadContent } from '../src/core/content.js';
import { FakeModel } from '../src/core/model.js';
import { DevTokenAuthProvider, issueDevToken } from '../src/core/auth.js';
import { createStudentApp } from '../src/student/app.js';
import { setLogSink } from '../src/core/log.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EXAMPLE_CONTENT = path.join(ROOT, 'content.example');

// 測試時把營運日誌收進陣列（也讓測試輸出乾淨）
export const LOGS = [];
setLogSink(line => LOGS.push(line));

export function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'stat-tutor-test-')); }

export function baseCfg(dir, over = {}) {
  return {
    role: 'student', tutorDbPath: path.join(dir, 'tutor', 'tutor.db'), contentDir: EXAMPLE_CONTENT,
    hashPepper: 'test-pepper-0123456789', cookieSecure: false, sessionTtlHours: 1, courseId: 'test-course',
    authProvider: 'dev', modelTimeoutMs: 2000, pendingGraceMs: 500, dailyLimitPerStudent: 1000,
    price: { input: 3, output: 15, cacheWrite: 0, cacheRead: 0 }, ...over,
  };
}

export async function studentEnv(over = {}, modelOpts = {}) {
  const dir = tmpDir();
  const cfg = baseCfg(dir, over);
  const db = openTutorDb(cfg.tutorDbPath);
  const content = await loadContent(cfg.contentDir);
  const model = new FakeModel(modelOpts);
  const { app, engine } = createStudentApp({ db, content, model, cfg, authProvider: new DevTokenAuthProvider(db), offered: [{ concept: 'p', mode: 'pre' }] });
  return { dir, cfg, db, content, model, app, engine };
}

// 簡易 cookie jar
export function client(app) {
  let cookie = '';
  const call = async (method, url, body) => {
    const headers = {};
    if (cookie) headers.cookie = cookie;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await app.request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0].endsWith('=') ? '' : sc.split(';')[0];
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  return { get: u => call('GET', u), post: (u, b = {}) => call('POST', u, b), raw: call, get cookie() { return cookie; } };
}

export async function loginStudent(env, login = 'FAKE001') {
  const token = issueDevToken(env.db, login);
  const c = client(env.app);
  const r = await c.post('/api/login', { login, token });
  if (r.status !== 200) throw new Error('login failed ' + r.status);
  return c;
}

export const rid = () => crypto.randomUUID();
