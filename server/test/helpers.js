import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openTutorDb } from '../src/db/tutor.js';
import { openDb } from '../src/db/sqlite.js';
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
    authProvider: 'dev', modelTimeoutMs: 2000, pendingGraceMs: 500, dailyLimitPerStudent: 1000, leaseMs: 30000,
    price: { input: 3, output: 15, cacheWrite: 0, cacheRead: 0 }, ...over,
  };
}

export async function makeStudentApp(db, cfg, model) {
  const content = await loadContent(cfg.contentDir);
  return { content, ...createStudentApp({ db, content, model, cfg, authProvider: new DevTokenAuthProvider(db), offered: [{ concept: 'p', mode: 'pre' }] }) };
}

export async function studentEnv(over = {}, modelOpts = {}) {
  const dir = tmpDir();
  const cfg = baseCfg(dir, over);
  const db = openTutorDb(cfg.tutorDbPath);
  const model = new FakeModel(modelOpts);
  const { app, engine, content } = await makeStudentApp(db, cfg, model);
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
    if (sc) cookie = /=;|Max-Age=0/i.test(sc) ? '' : sc.split(';')[0];
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  return { get: u => call('GET', u), post: (u, b = {}) => call('POST', u, b), raw: call, get cookie() { return cookie; }, set cookie(v) { cookie = v; } };
}

export async function loginStudent(env, login = 'FAKE001', app = env.app) {
  const token = issueDevToken(env.db, login);
  const c = client(app);
  const r = await c.post('/api/login', { login, token });
  if (r.status !== 200) throw new Error('login failed ' + r.status);
  return c;
}

// 一個「分頁」：記住它最後看到的 session 狀態與輪次版本
export class Tab {
  constructor(c, view) { this.c = c; this.view = view; }
  static async open(env, login = 'FAKE001') {
    const c = await loginStudent(env, login);
    const r = await c.post('/api/sessions', { concept: 'p', mode: 'pre' });
    if (r.status !== 200) throw new Error('start failed');
    return new Tab(c, r.json.session);
  }
  get url() { return `/api/sessions/${this.view.session_id}/answer`; }
  async refresh() { this.view = (await this.c.get(`/api/sessions/${this.view.session_id}`)).json.session; return this.view; }
  async answer(text, { id = rid(), version = this.view.turn_version } = {}) {
    const r = await this.c.post(this.url, { request_id: id, text, turn_version: version });
    if (r.status === 200) this.view = r.json.session;
    return r;
  }
}

export const rid = () => crypto.randomUUID();
export { openDb, issueDevToken };
