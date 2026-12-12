// 教材模組：從 CONTENT_DIR 讀 concepts.js（伺服器端私有）。
// 學生端只能拿到 publicQuestion() 的結果：題目文字、R 輸出、遷移題（輪到時才給）。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function loadContent(contentDir) {
  if (!contentDir) throw new Error('CONTENT_DIR 未設定');
  const file = path.resolve(contentDir, 'concepts.js');
  if (!fs.existsSync(file)) throw new Error(`找不到教材：${file}`);
  const mod = await import(pathToFileURL(file).href);
  const { C, RUBRIC, MODES } = mod;
  if (!C || !RUBRIC || !MODES) throw new Error('教材缺少 C／RUBRIC／MODES');
  for (const [id, c] of Object.entries(C)) {
    for (const k of ['name', 'answer', 'keys', 'mis', 'pre', 'transfer']) {
      if (!c[k]) throw new Error(`教材 ${id} 缺少欄位 ${k}`);
    }
  }
  return Object.freeze({ C, RUBRIC, MODES, version: String(mod.CONTENT_VERSION || 'unversioned') });
}

export function parseOffered(spec) {
  return String(spec || 'p:pre').split(',').map(s => s.trim()).filter(Boolean)
    .map(s => { const [concept, mode] = s.split(':'); return { concept, mode }; });
}

export function questionText(c, mode) { return mode === 'hw' ? c.hw : c.pre; }

// 學生端可見欄位白名單
export function publicConcept(content, conceptId, mode) {
  const c = content.C[conceptId];
  return {
    concept: conceptId,
    name: c.name,
    mode,
    mode_name: content.MODES[mode],
    question: questionText(c, mode),
    ...(mode === 'hw' && c.r ? { r_output: c.r } : {}),
  };
}

export const rubricLabels = content => content.RUBRIC.map(r => ({ s: r.s, l: r.l }));
