import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDb(file, { readOnly = false } = {}) {
  if (file !== ':memory:' && !readOnly) fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { readOnly });
  if (!readOnly) {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
  }
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

export const sqliteVersion = db => db.prepare('select sqlite_version() v').get().v;

export class SchemaMismatchError extends Error {}

// 結構版本（PRAGMA user_version）。空資料庫：建立結構並寫入版本。
// 已有資料表但版本不符（例如 7e3537d 原型建立的資料庫）：明確報錯，不嘗試沿用或遷移。
export function applySchema(db, name, schema, version) {
  const cur = db.prepare('PRAGMA user_version').get().user_version;
  const tables = db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type = 'table'").get().n;
  if (tables === 0) {
    db.exec('BEGIN IMMEDIATE');
    try { db.exec(schema); db.exec(`PRAGMA user_version = ${version}`); db.exec('COMMIT'); }
    catch (e) { db.exec('ROLLBACK'); throw e; }
    return;
  }
  if (cur !== version) {
    throw new SchemaMismatchError(`${name} 的結構版本是 ${cur}，這個版本需要 ${version}。舊版原型建立的資料庫不能沿用，請改用新的資料卷（見 deploy/README.md「舊資料卷」）。`);
  }
}
