import test from 'node:test';
import assert from 'node:assert/strict';
import { newRequestId } from '../public/rid.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('request_id：有 randomUUID 時直接用', () => {
  assert.match(newRequestId(), UUID);
});
test('request_id：非安全上下文（沒有 randomUUID）改用 getRandomValues', () => {
  const insecure = { getRandomValues: a => globalThis.crypto.getRandomValues(a) };
  const ids = new Set(Array.from({ length: 200 }, () => newRequestId(insecure)));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.match(id, UUID);
});
test('request_id：連 getRandomValues 都沒有時仍產生合法格式', () => {
  assert.match(newRequestId({}), UUID);
});

import { submitAnswer, makeSubmission } from '../public/submit.js';
const noSleep = async () => {};

test('送出綁定不可變的 session、request_id、文字與版本；重送用同一組值', async () => {
  const view = { session_id: 'S1', turn_version: 2 };
  const sub = makeSubmission(view, 'req-00000001', '答案');
  view.turn_version = 9;   // 之後畫面狀態改變，不影響已送出的值
  assert.throws(() => { sub.text = 'x'; });
  const seen = [];
  let n = 0;
  const api = async (m, url, body) => { seen.push({ url, ...body }); n++; if (n === 1) throw new Error('net'); if (n === 2) return { status: 202, d: {} }; return { status: 200, d: { session: { session_id: 'S1', turn_version: 3 } } }; };
  const out = await submitAnswer({ api, sub, isCurrent: () => true, sleep: noSleep });
  assert.equal(out.kind, 'ok');
  assert.equal(seen.length, 3);
  for (const s of seen) assert.deepEqual(s, { url: '/api/sessions/S1/answer', request_id: 'req-00000001', text: '答案', turn_version: 2 });
});

test('切換題目或登出後：停止輪詢並忽略舊回覆', async () => {
  let current = true, calls = 0;
  const api = async () => { calls++; if (calls === 2) current = false; return { status: 202, d: {} }; };
  const out = await submitAnswer({ api, sub: makeSubmission({ session_id: 'S1', turn_version: 0 }, 'req-00000002', 'a'), isCurrent: () => current, sleep: noSleep });
  assert.equal(out.kind, 'cancelled');
  assert.equal(calls, 2);
  // 回覆抵達時已不是同一輪：忽略
  let cur2 = true;
  const out2 = await submitAnswer({ api: async () => { cur2 = false; return { status: 200, d: { session: { session_id: 'S1' } } }; },
    sub: makeSubmission({ session_id: 'S1', turn_version: 0 }, 'req-00000003', 'a'), isCurrent: () => cur2, sleep: noSleep });
  assert.equal(out2.kind, 'cancelled');
  // 回覆屬於別的 session：忽略
  const out3 = await submitAnswer({ api: async () => ({ status: 200, d: { session: { session_id: 'S2' } } }),
    sub: makeSubmission({ session_id: 'S1', turn_version: 0 }, 'req-00000004', 'a'), isCurrent: () => true, sleep: noSleep });
  assert.equal(out3.kind, 'cancelled');
});
