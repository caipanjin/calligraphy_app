/**
 * 精选书家名单的单元测试
 *
 * 这份名单是手写的 60 个 slug，最容易出的错是「抄错一个 slug」——
 * 站内没有这个人，UI 就静默少显示一位，谁也不会发现。所以要逐条校验。
 */
import assert from 'node:assert/strict';
import { SHUFA_AUTHORS } from '../src/data/shufaAuthors.js';
import {
  FEATURED_AUTHOR_SLUGS,
  FEATURED_AUTHORS,
  pickFeaturedAuthors,
} from '../src/data/featuredAuthors.js';

const checks = [];
const check = (name, fn) => {
  try {
    fn();
    checks.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    checks.push({ name, ok: false, error });
    console.log(`FAIL  ${name}\n      ${error.message}`);
  }
};

check('精选名单恰好 60 位', () => {
  assert.equal(FEATURED_AUTHOR_SLUGS.length, 60);
});

check('slug 无重复', () => {
  assert.equal(new Set(FEATURED_AUTHOR_SLUGS).size, FEATURED_AUTHOR_SLUGS.length);
});

check('每个 slug 都能在名录里找到（抄错 slug 会静默少一位）', () => {
  const bySlug = new Map(SHUFA_AUTHORS.map((item) => [item[2], item]));
  const missing = FEATURED_AUTHOR_SLUGS.filter((slug) => !bySlug.has(slug));
  assert.deepEqual(missing, [], `名录中不存在：${missing.join('、')}`);
});

check('解析结果数量与名单一致（无静默丢弃）', () => {
  assert.equal(FEATURED_AUTHORS.length, FEATURED_AUTHOR_SLUGS.length);
});

check('顺序与名单一致（朝代脉络不能被名录顺序打乱）', () => {
  assert.deepEqual(
    FEATURED_AUTHORS.map((item) => item[2]),
    FEATURED_AUTHOR_SLUGS,
  );
});

check('包含书法史必学名家', () => {
  const names = FEATURED_AUTHORS.map((item) => item[1]);
  ['王羲之', '王献之', '颜真卿', '柳公权', '欧阳询', '苏轼', '米芾', '赵孟頫', '董其昌'].forEach(
    (name) => assert.ok(names.includes(name), `缺少 ${name}`),
  );
});

check('不含佚名与只有一两件作品的冷门人物', () => {
  const names = FEATURED_AUTHORS.map((item) => item[1]);
  assert.ok(!names.includes('佚名'), '不该出现「佚名」');
  // 站点原始顺序里排在最前的那批冷门人物
  ['天球', '之芑', '仇绋', '堂溪协', '朱登'].forEach((name) =>
    assert.ok(!names.includes(name), `不该出现冷门人物 ${name}`),
  );
});

check('朝代覆盖先秦到近现代（不能全是明清）', () => {
  const dynasties = new Set(FEATURED_AUTHORS.map((item) => item[0]));
  ['秦汉', '魏晋南北朝', '隋唐', '宋辽金', '元', '明', '清', '近现代'].forEach((d) =>
    assert.ok(dynasties.has(d), `缺少朝代 ${d}`),
  );
});

check('首段是秦汉篆隶、末段是近现代（按书法史而非作品数排序）', () => {
  assert.equal(FEATURED_AUTHORS[0][1], '李斯');
  const tail = FEATURED_AUTHORS.slice(-4).map((item) => item[0]);
  assert.ok(
    tail.every((d) => d === '近现代'),
    `末尾应是近现代，实际 ${tail.join('、')}`,
  );
});

check('pickFeaturedAuthors 对缺失 slug 容错（少显示而不是崩）', () => {
  const result = pickFeaturedAuthors([['秦汉', '李斯', 'li-si', 4]]);
  assert.equal(result.length, 1);
  assert.equal(result[0][1], '李斯');
});

check('pickFeaturedAuthors 对空/非法输入安全', () => {
  assert.deepEqual(pickFeaturedAuthors(null), []);
  assert.deepEqual(pickFeaturedAuthors(undefined), []);
  assert.deepEqual(pickFeaturedAuthors([]), []);
});

const failed = checks.filter((item) => !item.ok);
console.log(`\n${checks.length - failed.length} passed, ${failed.length} failed`);
if (failed.length) process.exit(1);
