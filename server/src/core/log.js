// 營運日誌：只記時間、路由、狀態碼、耗時、token 數等；不得寫作答原文或模型回覆。
// 呼叫端只能傳白名單欄位，其他欄位一律丟棄。
const ALLOWED = new Set(['evt', 'route', 'method', 'status', 'ms', 'kind', 'model', 'input_tokens', 'output_tokens',
  'cache_write_tokens', 'cache_read_tokens', 'error', 'state', 'count', 'service', 'sqlite_version', 'host', 'port']);

let sink = line => process.stdout.write(line + '\n');
export function setLogSink(fn) { const prev = sink; sink = fn; return prev; }

export function opsLog(fields) {
  const out = { t: new Date().toISOString() };
  for (const [k, v] of Object.entries(fields || {})) {
    if (!ALLOWED.has(k)) continue;
    out[k] = typeof v === 'string' ? v.slice(0, 120) : v;
  }
  sink(JSON.stringify(out));
}

export const requestLogger = service => async (c, next) => {
  const t0 = Date.now();
  await next();
  // 路徑中的 id 換成 :id，避免日誌成為可串接的個人軌跡
  const route = c.req.path.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id');
  opsLog({ evt: 'http', service, method: c.req.method, route, status: c.res.status, ms: Date.now() - t0 });
};
