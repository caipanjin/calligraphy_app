/**
 * 生成 src/data/shufaSimplify.js（繁→简逐字映射表）
 *
 * cnshufa 的作品名是繁体（「晉 王獻之 相過帖」），用户却习惯用简体搜。
 * 这里从 OpenCC 的 TSCharacters 词典里抽出「单字→单字」的映射，压成一个
 * 紧凑字符串随包发布，搜索时对文本和关键词做同一套归一化即可互相命中。
 *
 * 用法（需要先准备 opencc-js 的词典文件）：
 *   curl -sL -o /tmp/opencc.tgz https://registry.npmjs.org/opencc-js/-/opencc-js-1.4.2.tgz
 *   tar xzf /tmp/opencc.tgz -C /tmp
 *   node scripts/gen-shufa-simplify.mjs /tmp/package/dist/esm-lib/dict/TSCharacters.js
 */
import fs from 'node:fs';

const dictPath = process.argv[2];
if (!dictPath || !fs.existsSync(dictPath)) {
  console.error('用法: node scripts/gen-shufa-simplify.mjs <TSCharacters.js 路径>');
  process.exit(1);
}

const raw = fs.readFileSync(dictPath, 'utf8');
const literal = /"([\s\S]*)"/.exec(raw);
if (!literal) {
  console.error('词典格式无法识别');
  process.exit(1);
}

const pairs = literal[1]
  .split('|')
  .map((entry) => entry.split(' '))
  .filter(
    ([from, to]) =>
      from &&
      to &&
      [...from].length === 1 &&
      [...to].length === 1 &&
      from !== to &&
      /[\u3400-\u9fff]/.test(from),
  );

const body = pairs.map(([from, to]) => `${from}${to}`).join('');
const content = `/**
 * 繁→简逐字映射（${pairs.length} 组，来自 OpenCC 的 TSCharacters 词典，Apache-2.0）
 *
 * 只为搜索归一化服务：cnshufa 的作品名是繁体，用户输入多是简体。
 * 用法见 src/utils/cnshufa.js 的 normalizeForSearch。
 *
 * 由 scripts/gen-shufa-simplify.mjs 生成，请勿手改。
 */
export const SHUFA_T2S_PAIRS = '${body}';
`;
fs.writeFileSync('src/data/shufaSimplify.js', content);
console.log(
  `wrote src/data/shufaSimplify.js（${pairs.length} 组，${Buffer.byteLength(content)} 字节）`,
);
