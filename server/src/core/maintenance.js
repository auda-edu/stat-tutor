// 維護鎖：還原期間放在 tutor 資料夾（student-api 與 admin 都掛載）的 MAINTENANCE 檔。
// 兩個服務啟動時都檢查：有維護鎖就拒絕啟動；取得租約後再檢查一次，避免與還原的檢查互相錯過。
// 鎖檔內容是 JSON，還原過程把每一步搬移記在裡面，程序中途被中止時可據此人工復原。
import fs from 'node:fs';
import path from 'node:path';

export const MAINTENANCE_FILE = 'MAINTENANCE';
export const maintenancePath = tutorDbPath => path.join(path.dirname(tutorDbPath), MAINTENANCE_FILE);

export class MaintenanceError extends Error {}

export function assertNotInMaintenance(tutorDbPath) {
  const p = maintenancePath(tutorDbPath);
  let exists;
  try { exists = fs.existsSync(p); } catch (e) { throw new MaintenanceError(`無法讀取維護狀態：${e.message}`); }
  if (exists) throw new MaintenanceError(`維護中（${p}），拒絕啟動`);
}

// 建立維護鎖（已存在就失敗：可能有另一個還原正在進行或上次中斷）
export function beginMaintenance(tutorDbPath, info) {
  const p = maintenancePath(tutorDbPath);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  try { fs.writeFileSync(p, JSON.stringify({ ...info, started_at: new Date().toISOString(), steps: [] }, null, 2), { flag: 'wx', mode: 0o660 }); }
  catch (e) {
    if (e.code === 'EEXIST') throw new MaintenanceError(`已有維護鎖 ${p}：可能有另一個還原正在進行，或上次還原中斷（見 deploy/README.md「還原中斷時的人工復原」）`);
    throw e;
  }
  return p;
}

export function writeMaintenance(p, state) {
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o660 });
  fs.renameSync(tmp, p);
}

export function endMaintenance(p) { fs.rmSync(p, { force: true }); }
