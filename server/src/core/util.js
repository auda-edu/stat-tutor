import crypto from 'node:crypto';

export const now = () => Date.now();
export const iso = (ms = Date.now()) => new Date(ms).toISOString();
export const uuid = () => crypto.randomUUID();
export const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');

// 外部身分（Portal sub 或開發用帳號）→ 雜湊。資料庫只存雜湊，不存學號。
export const subHash = (pepper, provider, sub) =>
  crypto.createHmac('sha256', pepper).update(`${provider}:${sub}`).digest('hex');

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}
export function verifyPassword(pw, stored) {
  const [alg, s, k] = String(stored || '').split('$');
  if (alg !== 'scrypt' || !s || !k) return false;
  const key = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 32);
  const want = Buffer.from(k, 'base64');
  return want.length === key.length && crypto.timingSafeEqual(key, want);
}

// 在 BEGIN IMMEDIATE 交易中執行 fn；失敗則回滾。
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}
