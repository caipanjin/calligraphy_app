/**
 * 掩码级 golden 回归：用真实图（分析尺寸 RGB）跑**真实 buildInkMask**，
 * 逐像素比对 ink / faint 快照，并检查几条与底色/选色/朱红相关的语义不变量。
 *
 * 与 test-segment-fixtures.mjs 的分工：
 *   - segment-fixtures：掩码 → 切分（segmentFromMasks）的框级快照
 *   - segment-mask：像素 → 掩码（buildInkMask）的掩码级快照
 * 只改掩码层（颜色分类、底色、反色、朱红过滤）时，这里会先报警。
 *
 * 运行：
 *   node scripts/test-segment-mask.mjs
 *   node scripts/gen-segment-masks.mjs   # 有意更新快照
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { buildInkMask } from '../src/utils/segment.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HERE, 'fixtures', 'segment-mask');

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

const unpack = (buf, length) => {
  const expected = Math.ceil(length / 8);
  assert.equal(buf.length, expected, `掩码长度不符：期望 ${expected} 字节，实际 ${buf.length}`);
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (buf[i >> 3] >> (7 - (i & 7))) & 1;
  return out;
};

/** 读入一张真实图（RGB gzip）并跑真实 buildInkMask */
const buildCaseMask = (testCase) => {
  const input = JSON.parse(fs.readFileSync(path.join(DIR, `${testCase.input}.input.json`), 'utf8'));
  const rgb = zlib.gunzipSync(fs.readFileSync(path.join(DIR, `${testCase.input}.rgb.gz`)));
  const { width: W, height: H } = input;
  assert.equal(rgb.length, W * H * 3, `${testCase.input} 像素数据长度不符`);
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
  try {
    const mask = buildInkMask({ naturalWidth: W, naturalHeight: H }, Math.max(W, H), {
      ...(testCase.options || {}),
    });
    return { mask, rgba };
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
};

const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8'));

for (const testCase of manifest.cases) {
  const { mask, rgba } = buildCaseMask(testCase);
  const expected = JSON.parse(fs.readFileSync(path.join(DIR, `${testCase.name}.json`), 'utf8'));
  const pixelCount = mask.width * mask.height;

  check(`${testCase.name}：阈值 / ink / faint 与快照一致`, () => {
    assert.equal(mask.width, expected.width);
    assert.equal(mask.height, expected.height);
    assert.equal(mask.threshold, expected.threshold, 'Otsu 阈值变了');
    const ink = unpack(fs.readFileSync(path.join(DIR, `${testCase.name}.ink.bin`)), pixelCount);
    const faint = unpack(fs.readFileSync(path.join(DIR, `${testCase.name}.faint.bin`)), pixelCount);
    for (let p = 0; p < pixelCount; p += 1) {
      if (mask.ink[p] !== ink[p]) {
        const x = p % mask.width;
        const y = Math.floor(p / mask.width);
        assert.fail(`ink 在 (${x},${y}) 不一致：实际 ${mask.ink[p]}，快照 ${ink[p]}`);
      }
      if (mask.faint[p] !== faint[p]) {
        const x = p % mask.width;
        const y = Math.floor(p / mask.width);
        assert.fail(`faint 在 (${x},${y}) 不一致：实际 ${mask.faint[p]}，快照 ${faint[p]}`);
      }
    }
  });

  if (testCase.expectBorderClean)
    check(`${testCase.name}：画面外圈不应被当成墨迹`, () => {
      // 四角各取 2% 内缩的小块：真实图里这里是纸边/装裱/白纸圈
      const inset = Math.max(2, Math.round(Math.min(mask.width, mask.height) * 0.02));
      const corners = [
        [0, 0],
        [mask.width - inset, 0],
        [0, mask.height - inset],
        [mask.width - inset, mask.height - inset],
      ];
      for (const [x0, y0] of corners) {
        let ink = 0;
        for (let y = y0; y < y0 + inset; y += 1) {
          for (let x = x0; x < x0 + inset; x += 1) ink += mask.ink[y * mask.width + x];
        }
        assert.equal(ink, 0, `角落 (${x0},${y0}) 有 ${ink} 个墨迹像素，应被底色/边框逻辑排除`);
      }
    });

  check(`${testCase.name}：墨迹存在（没有把整幅判成背景）`, () => {
    let ink = 0;
    for (let p = 0; p < pixelCount; p += 1) ink += mask.ink[p];
    assert.ok(ink > pixelCount * 0.02, `墨迹只有 ${ink} 像素，疑似分类失效`);
  });

  // 语义不变量：高饱和红像素（红界格/朱红印章）默认不进墨迹
  const redThreshold = testCase.options && testCase.options.ignoreRed ? 24 : 60;
  check(`${testCase.name}：高饱和红色干扰不算墨迹（判据 ${redThreshold}）`, () => {
    let offenders = 0;
    for (let p = 0; p < pixelCount; p += 1) {
      const i = p * 4;
      const red = rgba[i] - Math.max(rgba[i + 1], rgba[i + 2]);
      if (red > redThreshold && mask.ink[p]) offenders += 1;
    }
    assert.equal(offenders, 0, `有 ${offenders} 个红色像素被算成墨迹`);
  });
}

console.log(`\n${passed} 项通过`);
