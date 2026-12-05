/** 练习记录模块的纯逻辑测试（不依赖真实 IndexedDB） */
import assert from 'node:assert/strict';
import {
  practiceKey,
  dailyKey,
  countPracticed,
  PRACTICE_THRESHOLD_MS,
} from '../src/utils/practiceStore.js';
import { freePickIndex } from '../src/utils/charNav.js';

let passed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name} — ${error.message}`);
    process.exitCode = 1;
  }
};

check('练习记录键：图片哈希 + 索引', () => {
  assert.equal(practiceKey('abc123', 5), 'abc123:5');
  assert.equal(practiceKey('abc123', 0), 'abc123:0');
});

check('不同图片/不同索引的键互不相同', () => {
  assert.notEqual(practiceKey('a', 1), practiceKey('a', 2));
  assert.notEqual(practiceKey('a', 1), practiceKey('b', 1));
});

check('日期键格式 YYYY-MM-DD 且补零', () => {
  assert.equal(dailyKey(new Date(2026, 0, 5)), '2026-01-05');
  assert.equal(dailyKey(new Date(2026, 11, 31)), '2026-12-31');
});

check('日期键：月末边界正确', () => {
  assert.equal(dailyKey(new Date(2026, 1, 28)), '2026-02-28');
});

check('已练字数：只统计 count > 0 的记录', () => {
  const records = new Map([
    [0, { index: 0, count: 3 }],
    [1, { index: 1, count: 0 }],
    [2, { index: 2, count: 1 }],
  ]);
  assert.equal(countPracticed(records), 2);
});

check('已练字数：空记录返回 0', () => {
  assert.equal(countPracticed(new Map()), 0);
});

check('3 秒阈值常量正确', () => {
  assert.equal(PRACTICE_THRESHOLD_MS, 3000);
});

/* ---------- 自由点选（无字框）的练习索引 ---------- */

check('自由点选索引恒为负数，绝不与真实字框索引冲突', () => {
  const samples = [
    [{ x: 0, y: 0, width: 10, height: 10 }, 100, 100],
    [{ x: 40, y: 40, width: 20, height: 20 }, 100, 100],
    [{ x: 500, y: 900, width: 100, height: 100 }, 1000, 2000],
    [{ x: 0, y: 0, width: 1000, height: 2000 }, 1000, 2000],
  ];
  samples.forEach(([vb, w, h]) => {
    const index = freePickIndex(vb, w, h);
    assert.ok(Number.isFinite(index), `应得到有限数值，实际 ${index}`);
    assert.ok(index < 0, `必须为负数（真实索引从 0 起），实际 ${index}`);
  });
});

check('自由点选索引：点在同一个字上落到同一个键', () => {
  const w = 1000;
  const h = 2000;
  // 同一格内的小偏移（量化到 1/32，格宽约 31px / 62px）应得到同一个键
  const a = freePickIndex({ x: 300, y: 600, width: 100, height: 100 }, w, h);
  const b = freePickIndex({ x: 305, y: 604, width: 100, height: 100 }, w, h);
  assert.equal(a, b);
});

check('自由点选索引：不同位置得到不同键', () => {
  const w = 1000;
  const h = 2000;
  const topLeft = freePickIndex({ x: 0, y: 0, width: 50, height: 50 }, w, h);
  const bottomRight = freePickIndex({ x: 900, y: 1900, width: 50, height: 50 }, w, h);
  assert.notEqual(topLeft, bottomRight);
});

check('自由点选索引：越界坐标被夹住，不产生非法键', () => {
  const w = 1000;
  const h = 2000;
  const inside = freePickIndex({ x: 0, y: 0, width: 10, height: 10 }, w, h);
  const outside = freePickIndex({ x: -500, y: -500, width: 10, height: 10 }, w, h);
  const beyond = freePickIndex({ x: 5000, y: 5000, width: 10, height: 10 }, w, h);
  assert.ok(Number.isFinite(outside) && outside < 0);
  assert.ok(Number.isFinite(beyond) && beyond < 0);
  // 夹到边界后应与各自的边界格一致
  assert.equal(outside, inside);
});

check('自由点选索引：非法入参返回 NaN（调用方据此跳过记录）', () => {
  assert.ok(Number.isNaN(freePickIndex(null, 100, 100)));
  assert.ok(Number.isNaN(freePickIndex({ x: 0, y: 0, width: 1, height: 1 }, 0, 100)));
  assert.ok(Number.isNaN(freePickIndex({ x: NaN, y: 0, width: 1, height: 1 }, 100, 100)));
});

console.log(`\n${passed} 项通过`);
