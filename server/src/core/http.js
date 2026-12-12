// 共用 HTTP 中介層
import { bodyLimit } from 'hono/body-limit';
import { HttpError } from './engine.js';

// JSON body 大小上限
export const limitBody = maxSize => bodyLimit({ maxSize, onError: c => c.json({ error: 'body_too_large' }, 413) });

// 只接受 JSON 的寫入請求：跨站表單無法送 application/json（會觸發 CORS 預檢），搭配 SameSite=Lax 降低 CSRF 風險。
export const jsonOnlyWrites = async (c, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const ct = c.req.header('content-type') || '';
    if (!ct.startsWith('application/json')) return c.json({ error: 'json_required' }, 415);
  }
  await next();
};

export const securityHeaders = async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Frame-Options', 'DENY');
  c.header('Cache-Control', 'no-store');
  c.header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'");
};

export function onError(err, c) {
  if (err instanceof HttpError) return c.json({ error: err.code, ...err.extra }, err.status);
  console.error(JSON.stringify({ t: new Date().toISOString(), evt: 'error', error: String(err && err.name) }));
  return c.json({ error: 'internal' }, 500);
}

export async function readJson(c) {
  try { return await c.req.json(); } catch { throw new HttpError(400, 'bad_json'); }
}
