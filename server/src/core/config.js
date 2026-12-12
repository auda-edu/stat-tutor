// 設定只從環境變數讀。學生服務與管理服務各有自己的載入函式：
// 學生服務的設定「刻意不含」研究資料庫路徑；管理服務的設定在 src/admin/config.js。
import path from 'node:path';

export const env = (k, d) => (process.env[k] ?? d);
export const int = (k, d) => { const v = parseInt(env(k, ''), 10); return Number.isFinite(v) ? v : d; };
export const bool = (k, d) => { const v = env(k, ''); return v === '' ? d : /^(1|true|yes|on)$/i.test(v); };

export function common() {
  const dataDir = env('DATA_DIR', path.resolve('data'));
  return {
    tutorDbPath: env('TUTOR_DB_PATH', path.join(dataDir, 'tutor', 'tutor.db')),
    contentDir: env('CONTENT_DIR', ''),
    hashPepper: env('HASH_PEPPER', ''),
    cookieSecure: bool('COOKIE_SECURE', false),
    sessionTtlHours: int('SESSION_TTL_HOURS', 12),
    courseId: env('COURSE_ID', 'biostat-dev'),
    authProvider: env('AUTH_PROVIDER', 'dev'),
  };
}

export function loadStudentConfig() {
  return Object.freeze({
    ...common(),
    role: 'student',
    host: env('STUDENT_BIND', '127.0.0.1'),
    port: int('STUDENT_PORT', 8787),
    modelProvider: env('MODEL_PROVIDER', 'fake'),
    anthropicApiKey: env('ANTHROPIC_API_KEY', ''),
    model: env('MODEL', 'claude-sonnet-5-5'),
    modelTimeoutMs: int('MODEL_TIMEOUT_MS', 30000),
    pendingGraceMs: int('PENDING_GRACE_MS', 15000),
    dailyLimitPerStudent: int('DAILY_LIMIT_PER_STUDENT', 200),
    leaseMs: int('LEASE_MS', 30000),
    // 每百萬 token 單價（美元），只用來記錄估算費用；以官方價目為準設定
    price: {
      input: Number(env('PRICE_INPUT_PER_MTOK', '0')),
      output: Number(env('PRICE_OUTPUT_PER_MTOK', '0')),
      cacheWrite: Number(env('PRICE_CACHE_WRITE_PER_MTOK', '0')),
      cacheRead: Number(env('PRICE_CACHE_READ_PER_MTOK', '0')),
    },
  });
}

export function requirePepper(cfg) {
  if (!cfg.hashPepper || cfg.hashPepper.length < 16) {
    throw new Error('HASH_PEPPER 未設定或太短（至少 16 字元）');
  }
}
