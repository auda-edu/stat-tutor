// 維護鎖（應用層）：tutor 資料夾（student-api 與 admin 都掛載）裡的 MAINTENANCE 檔。
// 兩個服務啟動時都檢查：有維護鎖就拒絕啟動；取得租約後再檢查一次。備份遇到維護鎖也拒絕執行。
// 還原切換時由 deploy/restore-switch.sh 寫入舊資料目錄，讓被換下的舊資料不會被誤啟動。
// （部署層另有 <DATA_ROOT>.MAINTENANCE，標示切換正在進行或未完成；見 deploy/README.md。）
import fs from 'node:fs';
import path from 'node:path';

export const MAINTENANCE_FILE = 'MAINTENANCE';
export const maintenancePath = tutorDbPath => path.join(path.dirname(tutorDbPath), MAINTENANCE_FILE);

export class MaintenanceError extends Error {}

export function assertNotInMaintenance(tutorDbPath) {
  const p = maintenancePath(tutorDbPath);
  let exists;
  try { exists = fs.existsSync(p); } catch (e) { throw new MaintenanceError(`無法讀取維護狀態：${e.message}`); }
  if (exists) throw new MaintenanceError(`維護中（${p}）`);
}
