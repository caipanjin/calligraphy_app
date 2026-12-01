/**
 * 掩码级 golden 生成器：用真实图（分析尺寸 RGB）跑**真实 buildInkMask**，
 * 把 ink / faint 位压缩成快照，供 test-segment-mask.mjs 回归。
 *
 * 为什么需要它：test-segment-fixtures.mjs 只把掩码喂给 segmentFromMasks，
 * 绕过了 buildInkMask —— 底色/选色/朱红/无彩墨过滤这些「掩码层」改动在那里
 * 完全测不到（v15 前就因此让夹具和线上行为脱节）。
 *
 * 输入：scripts/fixtures/segment-mask/<name>.rgb.gz（RGB 三通道，gzip）
 *      + <name>.input.json（宽高/原图尺寸/来源）
 * 输出：<case>.ink.bin / <case>.faint.bin / <case>.json
 *
 * 运行：
 *   node scripts/gen-segment-masks.mjs            # 生成/更新全部快照
 *   node scripts/gen-segment-masks.mjs red-grid   # 只更新一个
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { buildInkMask } from '../src/utils/segment.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HERE, 'fixtures', 'segment-mask');
const MANIFEST = path.join(DIR, 'manifest.json');

const packBits = (mask) => {
  const out = Buffer.alloc(Math.ceil(mask.length / 8));
  for (let i = 0; i < mask.length; i += 1) {
    if (mask[i]) out[i >> 3] |= 1 << (7 - (i & 7));
  }
  return out;
};

const ratio = (mask) => {
  let n = 0;
  for (let i = 0; i < mask.length; i += 1) n += mask[i] ? 1 : 0;
  return Number((n / mask.length).toFixed(4));
};

const only = process.argv[2] || '';
const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));

for (const testCase of manifest.cases) {
  if (only && !testCase.name.includes(only)) continue;
  const input = JSON.parse(fs.readFileSync(path.join(DIR, `${testCase.input}.input.json`), 'utf8'));
  const rgb = zlib.gunzipSync(fs.readFileSync(path.join(DIR, `${testCase.input}.rgb.gz`)));
  const { width: W, height: H } = input;
  if (rgb.length !== W * H * 3) {
    throw new Error(`${testCase.input} 尺寸不符：期望 ${W * H * 3} 字节，实际 ${rgb.length}`);
  }
  // 补 alpha=255，模拟 canvas getImageData 的输出
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p += 1) {
    rgba[p * 4] = rgb[p * 3];
    rgba[p * 4 + 1] = rgb[p * 3 + 1];
    rgba[p * 4 + 2] = rgb[p * 3 + 2];
    rgba[p * 4 + 3] = 255;
  }

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage() {},
        getImageData: () => ({ data: rgba }),
      }),
    }),
  };
  let mask;
  try {
    mask = buildInkMask({ naturalWidth: W, naturalHeight: H }, Math.max(W, H), {
      ...(testCase.options || {}),
    });
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }

  fs.writeFileSync(path.join(DIR, `${testCase.name}.ink.bin`), packBits(mask.ink));
  fs.writeFileSync(path.join(DIR, `${testCase.name}.faint.bin`), packBits(mask.faint));
  const meta = {
    name: testCase.name,
    input: testCase.input,
    options: testCase.options || {},
    width: W,
    height: H,
    imageWidth: input.imageWidth,
    imageHeight: input.imageHeight,
    threshold: mask.threshold,
    inkRatio: ratio(mask.ink),
    faintRatio: ratio(mask.faint),
    note: testCase.note || '',
  };
  fs.writeFileSync(path.join(DIR, `${testCase.name}.json`), `${JSON.stringify(meta, null, 2)}\n`);
  console.log(
    `SNAP ${testCase.name.padEnd(24)} ${W}x${H} th=${mask.threshold} ink=${meta.inkRatio} faint=${meta.faintRatio}`,
  );
}
