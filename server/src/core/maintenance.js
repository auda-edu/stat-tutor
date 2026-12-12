// 維護鎖。
//
// 部署層維護鎖（主要）：放在資料目錄之外的固定路徑（LOCK_ROOT/MAINTENANCE），以唯讀方式掛進容器（MAINTENANCE_LOCK）。
//   - 存在時兩個服務拒絕啟動；只有內容含 `services=allowed`（還原切換的驗證階段）才允許啟動。
//   - 存在時所有對外請求（健康檢查除外）一律回 503：切換驗證期間入口不接受任何業務寫入。
//   - 備份也拒絕執行。
// 應用層維護鎖：tutor 資料夾的 MAINTENANCE。還原切換時寫入被換下的舊資料目錄，讓舊資料不會被誤啟動。
import fs from 'node:fs';
import path from 'node:path';

export const MAINTENANCE_FILE = 'MAINTENANCE';
export const maintenancePath = tutorDbPath => path.join(path.dirname(tutorDbPath), MAINTENANCE_FILE);
export const deployLockPath = () => process.env.MAINTENANCE_LOCK || null;

export class MaintenanceError extends Error {}

export function assertNotInMaintenance(tutorDbPath) {
  const p = maintenancePath(tutorDbPath);
  let exists;
  try { exists = fs.existsSync(p); } catch (e) { throw new MaintenanceError(`無法讀取維護狀態：${e.message}`); }
  if (exists) throw new MaintenanceError(`維護中（${p}）`);
}

function readDeployLock(p) {
  try {
    if (!fs.existsSync(p)) return null;
    return fs.readFileSync(p, 'utf8');
  } catch (e) { throw new MaintenanceError(`無法讀取部署維護鎖 ${p}：${e.message}`); }
}

// 啟動檢查：部署維護鎖存在且沒有 services=allowed 就拒絕
export function assertDeployLockAllowsStart(p = deployLockPath()) {
  if (!p) return;
  const txt = readDeployLock(p);
  if (txt != null && !/^services=allowed$/m.test(txt)) throw new MaintenanceError(`部署維護鎖存在（${p}），拒絕啟動`);
}

// 備份等操作：部署維護鎖存在就拒絕
export function assertNoDeployLock(p = deployLockPath()) {
  if (p && readDeployLock(p) != null) throw new MaintenanceError(`部署維護鎖存在（${p}）`);
}

// Hono 中介層：部署維護鎖存在時，健康檢查以外的請求一律 503（每個請求都重新檢查，解鎖後立即恢復）
export function maintenanceGate(p, healthPath) {
  return async (c, next) => {
    if (p && c.req.path !== healthPath) {
      let locked = true;   // 讀不到就當作維護中
      try { locked = fs.existsSync(p); } catch {}
      if (locked) return c.json({ error: 'maintenance' }, 503);
    }
    return next();
  };
}

// REQUIRE_DATA=true（compose 設定）時，必要的資料庫檔必須已存在：資料卷沒掛上或被換成空目錄時拒絕啟動，不自動建立空庫
export function assertDataPresent(files) {
  if (process.env.REQUIRE_DATA !== 'true') return;
  const missing = files.filter(f => !fs.existsSync(f));
  if (missing.length) throw new MaintenanceError(`資料庫不存在：${missing.join('、')}（資料卷未掛上或尚未初始化；首次部署請用 ./up.sh --init）`);
}
