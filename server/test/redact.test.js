import test from 'node:test';
import assert from 'node:assert/strict';
import { redact } from '../src/core/redact.js';

test('遮蔽 9 位數學號樣式', () => {
  assert.equal(redact('我是 110201001，p 值是機率'), '我是 [學號]，p 值是機率');
  assert.equal(redact('學號110201001。'), '學號[學號]。');
  assert.equal(redact('全形１１０２０１００１'), '全形[學號]');
});
test('不誤遮其他數字', () => {
  assert.equal(redact('p = 0.03084，n = 5000，t = 2.214'), 'p = 0.03084，n = 5000，t = 2.214');
  assert.equal(redact('1234567890'), '1234567890'); // 10 位數不是學號樣式
  assert.equal(redact('12345678'), '12345678');
});
test('遮蔽 email', () => {
  assert.equal(redact('寄到 abc.d+x@cc.ncu.edu.tw 謝謝'), '寄到 [email] 謝謝');
  assert.equal(redact('a@b.co 與 110201001@g.ncu.edu.tw'), '[email] 與 [email]');
});
