// 管理服務（admin）與備份工具的設定。學生服務不得匯入本檔。
import path from 'node:path';
import { env, int, bool, common } from '../core/config.js';

export function loadAdminConfig() {
  const dataDir = env('DATA_DIR', path.resolve('data'));
  return Object.freeze({
    ...common(),
    role: 'admin',
    researchDbPath: env('RESEARCH_DB_PATH', path.join(dataDir, 'research', 'research.db')),
    adminDbPath: env('ADMIN_DB_PATH', path.join(dataDir, 'admin', 'admin.db')),
    host: env('ADMIN_BIND', '127.0.0.1'),
    port: int('ADMIN_PORT', 8788),
    researchEnabled: bool('RESEARCH_ENABLED', false),
    leaseMs: int('LEASE_MS', 30000),
  });
}
