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
