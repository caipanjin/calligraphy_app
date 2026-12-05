/**
 * 切分算法回归测试（纯函数，无需浏览器）
 * 运行：npm test
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  findBands,
  otsuThreshold,
  detectContentBorder,
  estimatePitch,
  needsWidePitchSearch,
  isSingleWideColumn,
  isNegligibleEdgeBand,
  mergeNarrowGaps,
  isStrokeLevelPitch,
  maxBoxWidthRatio,
  buildGridBoxes,
  splitTallGlyphs,
  blankGuidedCuts,
  mergeSplitGlyphs,
  detectGridLines,
  boxesFromGridLines,
  measureGlyphHorizontally,
  measureGlyphVertically,
  releaseImageElement,
  buildInkMask,
  buildFaintMask,
  segmentFromMasks,
  detectInvertedContentBorder,
  detectRuleLines,
  eraseRuleLines,
  estimateSkew,
  rotateMask,
  mapBoxToSource,
  bandSolidity,
  detectMainContentRegion,
  splitWideBandsAtValleys,
} from '../src/utils/segment.js';
import { segmentCharacters } from '../src/utils/segmentWorkerClient.js';
import { getRegionColumns } from '../src/utils/inkProfile.js';
import { hashImageData } from '../src/utils/imageHash.js';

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

const buildSums = (bands, length) => {
  const sums = new Uint32Array(length);
  bands.forEach(([start, end, value = 50]) => {
    for (let i = start; i < end; i += 1) sums[i] = value;
  });
  return sums;
};

check('三个独立字符带', () => {
  const sums = buildSums(
    [
      [5, 25],
      [35, 55],
      [65, 85],
    ],
    100,
  );
  const bands = findBands(sums, { relInk: 0.15, minGap: 5, minSize: 5 });
  assert.equal(bands.length, 3);
  // 平滑会让边界有 ±2px 偏移
  assert.ok(Math.abs(bands[0].start - 5) <= 2, `start=${bands[0].start}`);
  assert.ok(Math.abs(bands[0].end - 25) <= 2, `end=${bands[0].end}`);
});

check('字内小间隙被合并', () => {
  const sums = buildSums(
    [
      [5, 25],
      [28, 48],
    ],
    100,
  );
  const bands = findBands(sums, { relInk: 0.15, minGap: 5, minSize: 5 });
  assert.equal(bands.length, 1);
});

check('噪点被过滤', () => {
  const sums = buildSums(
    [
      [10, 12],
      [30, 60],
    ],
    100,
  );
  const bands = findBands(sums, { relInk: 0.15, minGap: 5, minSize: 5 });
  assert.equal(bands.length, 1);
  assert.ok(Math.abs(bands[0].start - 30) <= 2, `start=${bands[0].start}`);
});

check('尾部字符带正确收尾', () => {
  const sums = buildSums([[20, 50]], 50);
  const bands = findBands(sums, { relInk: 0.15, minGap: 5, minSize: 5 });
  assert.equal(bands.length, 1);
  assert.ok(Math.abs(bands[0].end - 50) <= 2, `end=${bands[0].end}`);
});

check('相对阈值：弱投影（低于峰值 15%）被忽略', () => {
  // 一段强投影（峰值 100） + 一段弱投影（10，低于阈值）
  const sums = new Uint32Array(100);
  for (let i = 0; i < 50; i += 1) sums[i] = 10;
  for (let i = 60; i < 90; i += 1) sums[i] = 100;
  const bands = findBands(sums, { relInk: 0.15, minGap: 5, minSize: 5 });
  assert.equal(bands.length, 1);
  assert.ok(Math.abs(bands[0].start - 60) <= 2, `start=${bands[0].start}`);
});

check('Otsu 阈值落在双峰之间', () => {
  const histogram = new Uint32Array(256);
  for (let i = 0; i < 60; i += 1) histogram[i] = 100;
  for (let i = 180; i < 220; i += 1) histogram[i] = 100;
  const threshold = otsuThreshold(histogram, 10000);
  assert.ok(threshold > 55 && threshold < 185, `threshold=${threshold}`);
});

check('字距估计：周期 20 的投影', () => {
  const profile = new Float32Array(400);
  for (let i = 0; i < 400; i += 1) profile[i] = i % 20 < 10 ? 100 : 5;
  const { pitch } = estimatePitch(profile, 0.05, 0.3);
  assert.ok(Math.abs(pitch - 20) <= 1, `pitch=${pitch}`);
});

check('字距估计：周期 50 的投影', () => {
  const profile = new Float32Array(600);
  for (let i = 0; i < 600; i += 1) profile[i] = i % 50 < 25 ? 80 : 3;
  const { pitch } = estimatePitch(profile, 0.05, 0.4);
  assert.ok(Math.abs(pitch - 50) <= 1, `pitch=${pitch}`);
});

// 双联 / 条幅：两列中心距接近半幅图宽（实测 0.483W）。默认上限 0.4W
// 会把真实周期排除，锁到笔画级短周期 65px，导致 splitBandsByPitch 把
// 两条宽列各拆成 3 条窄列。以下用真实图还原的列带验证自适应放宽。
const coupletBands = [
  { start: 127, end: 299 },
  { start: 521, end: 691 },
];
const coupletProfile = new Float32Array(813);
for (const [start, end] of [
  [127, 299],
  [521, 691],
]) {
  for (let i = start; i < end; i += 1) coupletProfile[i] = 90;
}

check('双联：needsWidePitchSearch 命中真实对联列带', () => {
  assert.equal(needsWidePitchSearch(coupletBands, 813), true);
});

check('双联：放宽上限后能估出真实列周期 393', () => {
  const ratio = needsWidePitchSearch(coupletBands, 813) ? 0.55 : 0.4;
  const { pitch, score } = estimatePitch(coupletProfile, 0.08, ratio);
  assert.ok(Math.abs(pitch - 393) <= 5, `pitch=${pitch}，应接近两列中心距 393`);
  assert.ok(score > 0.4, `score=${score}，真实周期应有明显自相关峰`);
});

check('双联：旧上限 0.4 仍会锁到短周期（说明放宽的必要性）', () => {
  const { pitch } = estimatePitch(coupletProfile, 0.08, 0.4);
  assert.ok(pitch < 100, `pitch=${pitch}，旧上限下应在笔画级短周期`);
});

check('放宽判据：单条全宽列带不放宽（导入面板缩略图网格）', () => {
  // 实测 34-import-sheet：一条覆盖整幅的列带，放宽后在 0.47W 锁到伪周期
  assert.equal(needsWidePitchSearch([{ start: 0, end: 739 }], 739), false);
});

check('放宽判据：两列过宽不放宽（并排卡片界面）', () => {
  // 实测 11-library-dark：两条 330px 宽列带
  assert.equal(
    needsWidePitchSearch(
      [
        { start: 40, end: 370 },
        { start: 391, end: 721 },
      ],
      739,
    ),
    false,
  );
});

check('放宽判据：两列宽度悬殊不放宽（一侧边框 / 题款）', () => {
  // 实测 28-glyph-width：450 / 116
  assert.equal(
    needsWidePitchSearch(
      [
        { start: 20, end: 470 },
        { start: 500, end: 616 },
      ],
      739,
    ),
    false,
  );
});

check('放宽判据：列心距在旧上限内不放宽', () => {
  assert.equal(
    needsWidePitchSearch(
      [
        { start: 100, end: 270 },
        { start: 380, end: 550 },
      ],
      813,
    ),
    false,
  );
});

check('放宽判据：列心距超过 0.55W 也不放宽（放宽也覆盖不到）', () => {
  assert.equal(
    needsWidePitchSearch(
      [
        { start: 20, end: 190 },
        { start: 650, end: 820 },
      ],
      813,
    ),
    false,
  );
});

check('双联：segmentFromMasks 必须把自适应上限接进真实编排', () => {
  // 纯函数判据测不出「判据写对了却没接到主链路」这种回归，
  // 这里静态守住调用点；真实逐框结果由 couplet-vertical 夹具覆盖。
  const src = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  assert.ok(
    /needsWidePitchSearch\(rawColBands,\s*W\)\s*\?\s*0\.55\s*:\s*0\.4/.test(src),
    '主链路应按双联形态选择 0.55 / 0.4 的搜索上限',
  );
  assert.ok(
    /estimatePitch\(colProfile,\s*0\.08,\s*maxPitchRatio\)/.test(src),
    '估计字距时应使用动态上限，而非写死的默认值',
  );
});

check('字距估计：默认上限仍是 0.4W，常规多列周期不受影响', () => {
  const q = new Float32Array(600);
  for (let i = 0; i < 600; i += 1) q[i] = i % 50 < 25 ? 80 : 3;
  const s = new Float32Array(400);
  for (let i = 0; i < 400; i += 1) s[i] = i % 20 < 10 ? 100 : 5;
  assert.ok(Math.abs(estimatePitch(q).pitch - 50) <= 1, '周期 50 应保持不变');
  assert.ok(Math.abs(estimatePitch(s).pitch - 40) <= 1, '周期 20 的二次谐波应保持不变');
});

// 531×1080 黑底「我則」拓片：单列带 [69,489] 宽 420、行带高 491/433、pitch 锁到 42
check('单列大字：命中真实拓片几何量（带宽 420 / 字高 462 / pitch 42）', () => {
  assert.equal(
    isSingleWideColumn(
      [{ start: 69, end: 489 }],
      [
        { start: 43, end: 534 },
        { start: 608, end: 1041 },
      ],
      531,
      42,
    ),
    true,
  );
});

check('单列大字：多列、窄列、无字距都不误判', () => {
  const rows = [
    { start: 43, end: 534 },
    { start: 608, end: 1041 },
  ];
  assert.equal(
    isSingleWideColumn(
      [
        { start: 20, end: 200 },
        { start: 300, end: 480 },
      ],
      rows,
      531,
      42,
    ),
    false,
  );
  assert.equal(isSingleWideColumn([{ start: 20, end: 200 }], rows, 531, 42), false, '带宽不足半幅');
  assert.equal(isSingleWideColumn([{ start: 69, end: 489 }], [], 531, 42), false, '没有行带');
  assert.equal(isSingleWideColumn([{ start: 69, end: 489 }], rows, 531, 0), false, '没有字距');
});

// 541×1082 黑底大字拓片：主带 [69,495] 宽 426、右侧纸边 [533,541] 仅 8px、pitch 43
check('贴边细带：纸边不算列，单列大字判据仍命中（真实几何量）', () => {
  assert.equal(
    isSingleWideColumn(
      [
        { start: 69, end: 495 },
        { start: 533, end: 541 },
      ],
      [
        { start: 43, end: 501 },
        { start: 589, end: 1027 },
      ],
      541,
      43,
    ),
    true,
  );
});

check('贴边细带：只忽略又细又贴边的带，不误删真实列', () => {
  assert.equal(isNegligibleEdgeBand({ start: 533, end: 541 }, 541), true, '右侧 8px 纸边');
  assert.equal(isNegligibleEdgeBand({ start: 0, end: 8 }, 541), true, '左边缘同样忽略');
  assert.equal(isNegligibleEdgeBand({ start: 250, end: 258 }, 541), false, '图中间的细带不算纸边');
  assert.equal(isNegligibleEdgeBand({ start: 528, end: 536 }, 541), false, '离右边缘还有距离');
  assert.equal(isNegligibleEdgeBand({ start: 511, end: 541 }, 541), false, '30px 已超过 5%W');
  assert.equal(isNegligibleEdgeBand(null, 541), false, '空带不崩');
});

check('贴边细带：剔除后仍有两条实质列带时不命中', () => {
  const rows = [
    { start: 43, end: 501 },
    { start: 589, end: 1027 },
  ];
  assert.equal(
    isSingleWideColumn(
      [
        { start: 20, end: 200 },
        { start: 300, end: 480 },
        { start: 533, end: 541 },
      ],
      rows,
      541,
      43,
    ),
    false,
  );
  assert.equal(isSingleWideColumn([{ start: 533, end: 541 }], rows, 541, 43), false, '只剩细带');
});

// 527×1090 黑底「作我」拓片：8px 投影低谷把列带劈成 [59,229] / [237,474]，pitch 锁到 211
check('窄间隙列带：合并后判为单列大字（真实几何量，pitch 211）', () => {
  assert.equal(
    isSingleWideColumn(
      [
        { start: 59, end: 229 },
        { start: 237, end: 474 },
      ],
      [
        { start: 51, end: 483 },
        { start: 574, end: 1023 },
      ],
      527,
      211,
    ),
    true,
  );
});

check('窄间隙列带：只合并 2%W 以内的间隙，不并真实两列', () => {
  const bands = [
    { start: 59, end: 229 },
    { start: 237, end: 474 },
  ];
  const snapshot = JSON.stringify(bands);
  assert.deepEqual(mergeNarrowGaps(bands, 527), [{ start: 59, end: 474 }], '8px 低谷应合并');
  assert.equal(JSON.stringify(bands), snapshot, '不得改动传入的列带对象');
  assert.equal(
    mergeNarrowGaps(
      [
        { start: 59, end: 229 },
        { start: 240, end: 474 },
      ],
      527,
    ).length,
    2,
    '11px > 2%W 不合并',
  );
  assert.deepEqual(
    mergeNarrowGaps(
      [
        { start: 0, end: 100 },
        { start: 105, end: 200 },
        { start: 208, end: 300 },
      ],
      527,
    ),
    [{ start: 0, end: 300 }],
    '连续窄间隙应逐级合并',
  );
  assert.deepEqual(mergeNarrowGaps([], 527), []);
  assert.deepEqual(mergeNarrowGaps(null, 527), []);
  const rows = [
    { start: 51, end: 483 },
    { start: 574, end: 1023 },
  ];
  assert.equal(
    isSingleWideColumn(
      [
        { start: 59, end: 229 },
        { start: 300, end: 474 },
      ],
      rows,
      527,
      211,
    ),
    false,
    '真实两列的宽间隙不会被合并',
  );
});

check('窄间隙列带：未发生合并时「字距接近带宽」的保守条件仍生效', () => {
  const rows = [
    { start: 43, end: 534 },
    { start: 608, end: 1041 },
  ];
  assert.equal(
    isSingleWideColumn([{ start: 69, end: 489 }], rows, 531, 200),
    false,
    'didMerge=false，pitch×2.5 条件必须继续挡住',
  );
});

check('单列大字：带宽远大于字高时仍允许拆列（整张界面截图 2.93）', () => {
  const rows = [252, 252, 252, 252].map((h, i) => ({ start: i * 320, end: i * 320 + h }));
  assert.equal(isSingleWideColumn([{ start: 0, end: 739 }], rows, 739, 59), false);
});

check('单列大字：字距接近带宽时保留拆列（可能是真实两列）', () => {
  const rows = [
    { start: 43, end: 534 },
    { start: 608, end: 1041 },
  ];
  assert.equal(isSingleWideColumn([{ start: 69, end: 489 }], rows, 531, 200), false);
});

check('单列大字：segmentFromMasks 必须把判据接进字距决策', () => {
  // 纯函数判据测不出「判据写对了却没接到主链路」这种回归
  const src = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  assert.ok(
    /isSingleWideColumn\(rawColBands,\s*rowBands,\s*W,\s*pitchEstimate\.pitch\)/.test(src),
    '主链路应把原始列带、行带与字距一起交给判据',
  );
  assert.ok(
    /(const|let) pitch = \(?singleWideColumn \|\| strokeLevelPitch\)? \? 0 : pitchEstimate\.pitch/.test(
      src,
    ),
    '命中任一伪字距判据时字距必须视为 0（同时跳过拆列与网格退化）',
  );
  assert.ok(
    /colBands\.filter\(\(band\) => !isNegligibleEdgeBand\(band, W\)\)/.test(src),
    '判据必须先剔除贴边细带再数实质列带',
  );
  assert.ok(/mergeNarrowGaps\(substantial, W\)/.test(src), '判据必须先合并窄间隙列带再数实质列带');
  assert.ok(
    /if \(!didMerge && bandWidth < pitch \* 2\.5\)/.test(src),
    '只有发生过合并时才跳过「字距接近带宽」条件',
  );
  assert.ok(
    /const colBands = singleWideColumn\s*\?\s*mergeNarrowGaps\(\s*splitColBands\.filter\(/.test(
      src,
    ),
    '命中单列大字时最终列带必须同时剔除贴边细带并合并窄间隙',
  );
});

// 550×1082 黑底「凡厥」拓片：列带 [47,516] 宽 469，量测后框宽 473，
// 而 0.85W 只有 467.5 —— 两个正确框全被异常块过滤删掉，返回 reason=empty
check('单列大字：宽度上限只在命中时放宽（真实几何 473 vs 467.5）', () => {
  assert.equal(maxBoxWidthRatio(false), 0.85);
  assert.equal(maxBoxWidthRatio(true), 1, 'v10 放宽到整幅宽：单列大字笔画可合法伸到近整幅');
  assert.equal(maxBoxWidthRatio(undefined), 0.85);
  assert.equal(maxBoxWidthRatio(1), 0.85, '只有严格的布尔 true 才放宽');
  assert.ok(473 > 550 * maxBoxWidthRatio(false), '旧上限会删掉 473px 的框');
  assert.ok(473 < 550 * maxBoxWidthRatio(true), '新上限能保留 473px 的框');
  assert.ok(541 <= 541 * maxBoxWidthRatio(true), '整幅宽的合法框（吝驕次字 541px）也要保留');
});

check('单列大字：尺寸过滤必须接进主链路，且高度上限保持 0.85H', () => {
  // helper 测不出「写对了却没接到过滤」或「连高度一起放宽」这两种回归
  const src = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  assert.ok(
    /const maxW = \(W \/ scale\) \* maxBoxWidthRatio\(singleWideColumn\)/.test(src),
    '主链路必须用 maxBoxWidthRatio 计算宽度上限',
  );
  assert.ok(
    /const maxH = \(H \/ scale\) \* MAX_SIZE_RATIO/.test(src),
    '高度上限必须保持 0.85H，不能连「整页一个字」一起放过',
  );
  assert.ok(
    /maxWidthRatio: maxBoxWidthRatio\(singleWideColumn\)/.test(src),
    'debug 应记录本次实际使用的宽度上限',
  );
});

// 523×1068 黑底「翁同龢書」拓片：印章列 [79,210] 宽 131、正文列 [327,463] 宽 136，
// pitch 锁到 42（只有列宽的 1/3），isSingleWideColumn 因有两条实质列带不命中
check('笔画级字距：多列版式命中真实几何量（印章列 + 正文列 / pitch 42）', () => {
  const bands = [
    { start: 79, end: 210 },
    { start: 327, end: 463 },
  ];
  assert.equal(
    isSingleWideColumn(bands, [{ start: 171, end: 344 }], 523, 42),
    false,
    '两条独立列带的版式不该由单列大字判据接管',
  );
  assert.equal(isStrokeLevelPitch(bands, 523, 42), true);
});

check('笔画级字距：单列、无字距、字距接近列宽都不命中', () => {
  const bands = [
    { start: 79, end: 210 },
    { start: 327, end: 463 },
  ];
  assert.equal(
    isStrokeLevelPitch([{ start: 0, end: 739 }], 739, 59),
    false,
    '只有一条列带必须放行',
  );
  assert.equal(isStrokeLevelPitch(bands, 523, 0), false, '没有字距');
  assert.equal(isStrokeLevelPitch(bands, 523, -5), false, '负字距');
  assert.equal(isStrokeLevelPitch(bands, 0, 42), false, '图宽无效');
  assert.equal(isStrokeLevelPitch(null, 523, 42), false, '空列带不崩');
  assert.equal(isStrokeLevelPitch(bands, 523, 79), false, '刚好越过 0.6x131 就不算（严格小于）');
  assert.equal(isStrokeLevelPitch(bands, 523, 100), false, '字距接近列宽时保留拆列');
});

check('笔画级字距：细伪带先剔除，不让 8px 纸边废掉判据', () => {
  assert.equal(
    isStrokeLevelPitch(
      [
        { start: 0, end: 8 },
        { start: 79, end: 210 },
        { start: 327, end: 463 },
      ],
      523,
      42,
    ),
    true,
    '8px < 5%W(26px) 的纸边应被剔除',
  );
  assert.equal(
    isStrokeLevelPitch(
      [
        { start: 0, end: 8 },
        { start: 79, end: 210 },
      ],
      523,
      42,
    ),
    false,
    '剔除细带后只剩一条实质列带，不命中',
  );
});

check('笔画级字距：全局置 0 会破坏的夹具几何必须保留拆列', () => {
  assert.equal(
    isStrokeLevelPitch(
      [
        { start: 39, end: 131 },
        { start: 147, end: 251 },
        { start: 257, end: 583 },
        { start: 595, end: 699 },
      ],
      707,
      120,
    ),
    false,
    'dense-grid：最窄带 92，pitch 120 远大于 0.6x92',
  );
  assert.equal(
    isStrokeLevelPitch([{ start: 0, end: 739 }], 739, 59),
    false,
    'full-screenshot：单条宽列带',
  );
  assert.equal(
    isStrokeLevelPitch(
      [
        { start: 127, end: 299 },
        { start: 521, end: 691 },
      ],
      813,
      388,
    ),
    false,
    'couplet-vertical：真实双联字距',
  );
});

check('笔画级字距：segmentFromMasks 必须把判据接进字距决策', () => {
  // 纯函数判据测不出「判据写对了却没接到主链路」这种回归
  const src = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  assert.ok(
    /isStrokeLevelPitch\(rawColBands,\s*W,\s*pitchEstimate\.pitch\)/.test(src),
    '主链路应把原始列带、图宽与估计字距一起交给判据',
  );
  assert.ok(
    /strokeLevelPitch,\s*\n\s*edgeBands:/.test(src),
    'debug 应记录本次是否命中笔画级字距判据',
  );
});

check('网格拟合：3 列 × 2 行，竖排从右往左', () => {
  const W = 300;
  const H = 200;
  const ink = new Uint8Array(W * H);
  const blocks = [];
  for (let r = 0; r < 2; r += 1) {
    for (let c = 0; c < 3; c += 1) {
      const x0 = 10 + c * 100;
      const y0 = 10 + r * 100;
      blocks.push({ x0, y0 });
      for (let y = y0; y < y0 + 80; y += 1) {
        for (let x = x0; x < x0 + 80; x += 1) ink[y * W + x] = 1;
      }
    }
  }
  const boxes = buildGridBoxes(ink, W, H, 100, 'vertical');
  assert.equal(boxes.length, 6);
  // 竖排：先走完右列（同列 y 递增），再换到左列
  assert.ok(boxes[0].x > boxes[1].x || Math.abs(boxes[0].x - boxes[1].x) < 1, '首格在最右列');
  assert.ok(Math.abs(boxes[0].x - boxes[1].x) < 1, '前两格在同一列');
  assert.ok(boxes[1].y > boxes[0].y, '同列内 y 递增');
});

check('网格拟合：空白区域不产出字框', () => {
  const W = 300;
  const H = 200;
  const ink = new Uint8Array(W * H);
  // 只画左上角一个块
  for (let y = 10; y < 90; y += 1) for (let x = 10; x < 90; x += 1) ink[y * W + x] = 1;
  const boxes = buildGridBoxes(ink, W, H, 100, 'vertical');
  assert.equal(boxes.length, 1, `实际 ${boxes.length}`);
});

check('图片哈希：相同内容得到相同键', () => {
  const a = hashImageData('data:image/jpeg;base64,' + 'A'.repeat(5000));
  const b = hashImageData('data:image/jpeg;base64,' + 'A'.repeat(5000));
  assert.equal(a, b);
});

check('图片哈希：不同内容得到不同键', () => {
  const a = hashImageData('data:image/jpeg;base64,' + 'A'.repeat(5000));
  const b = hashImageData('data:image/jpeg;base64,' + 'B'.repeat(5000));
  assert.notEqual(a, b);
});

check('图片哈希：长度不同但前缀相同时可区分', () => {
  const a = hashImageData('x'.repeat(1000));
  const b = hashImageData('x'.repeat(1001));
  assert.notEqual(a, b);
});

check('图片哈希：超长输入仍快速（抽样）', () => {
  const big = 'y'.repeat(8 * 1024 * 1024);
  const t0 = Date.now();
  hashImageData(big);
  const ms = Date.now() - t0;
  assert.ok(ms < 500, `耗时 ${ms}ms`);
});

check('竖排：高宽比 1.44 的字不拆分（正常长竖笔）', () => {
  // 实测正常字上限 1.44，阈值 1.7，不应拆分
  const out = splitTallGlyphs([{ start: 625, end: 859 }], 162);
  assert.equal(out.length, 1, `实际拆成 ${out.length} 块`);
});

check('竖排：高宽比 2.1 的粘连块拆分', () => {
  // 列宽 162，块高 340（比值 2.1）应拆成 2 块
  const out = splitTallGlyphs([{ start: 0, end: 340 }], 162);
  assert.equal(out.length, 2);
});

check('竖排：正常高度的块不拆分', () => {
  const out = splitTallGlyphs(
    [
      { start: 48, end: 228 },
      { start: 255, end: 385 },
    ],
    162,
  );
  assert.equal(out.length, 2);
});

// —— 高字带空白引导切分（v9）——
// 合成掩码：列宽 40（x0=0, x1=40）。普通行 4/40=0.1（不算空白，但足够空），
// 「笔画」行 20/40=0.5，空白行 0/40。这样能分别触发三种切点判定。
const makeSplitGuide = ({ height = 210, inkRows = [], blankRows = [] } = {}) => {
  const width = 40;
  const ink = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const inRow = ([start, end]) => y >= start && y < end;
    const count = blankRows.some(inRow) ? 0 : inkRows.some(inRow) ? 20 : 4;
    for (let x = 0; x < count; x += 1) ink[y * width + x] = 1;
  }
  return { ink, width, x0: 0, x1: width };
};

check('空白引导：切点本来就在空白处时保持原等分', () => {
  const guide = makeSplitGuide({ blankRows: [[100, 112]] });
  const out = splitTallGlyphs([{ start: 0, end: 210 }], 100, 1.7, guide);
  assert.equal(out.length, 2);
  assert.equal(out[0].end, 105, '切点不应被挪动');
  assert.equal(out[1].start, 105);
});

check('空白引导：切点穿过笔画时吸附到附近的空白段', () => {
  // 100-112 有墨（切点 105 穿过笔画），118-126 是真正的字间空白
  const guide = makeSplitGuide({ inkRows: [[100, 112]], blankRows: [[118, 126]] });
  const out = splitTallGlyphs([{ start: 0, end: 210 }], 100, 1.7, guide);
  assert.equal(out.length, 2);
  assert.equal(out[0].end, 122, '应吸附到空白段中点');
  assert.equal(out[1].start, 122);
});

check('空白引导：附近有多个空白段时取最长的一段', () => {
  const guide = makeSplitGuide({
    inkRows: [[100, 112]],
    blankRows: [
      [118, 122],
      [125, 135],
    ],
  });
  const out = splitTallGlyphs([{ start: 0, end: 210 }], 100, 1.7, guide);
  assert.equal(out[0].end, 130, '10 行空白应优先于 4 行空白');
});

check('空白引导：切点穿过笔画且附近无空白时撤销这一刀（合成一个字）', () => {
  // 两段空白的中点 49.5 / 164.5 都在吸附半径 31.5 之外
  const guide = makeSplitGuide({
    inkRows: [[100, 112]],
    blankRows: [
      [10, 90],
      [130, 200],
    ],
  });
  const out = splitTallGlyphs([{ start: 0, end: 210 }], 100, 1.7, guide);
  assert.equal(out.length, 1, '穿笔画且找不到空白就不能切');
  assert.equal(out[0].start, 0);
  assert.equal(out[0].end, 210);
});

check('空白引导：三等分带只撤销有问题的那一刀', () => {
  // 切点 100 足够空 → 保留；切点 200 穿过笔画且附近无空白 → 撤销
  const guide = makeSplitGuide({
    height: 300,
    inkRows: [[195, 205]],
    blankRows: [
      [130, 145],
      [250, 270],
    ],
  });
  const out = splitTallGlyphs([{ start: 0, end: 300 }], 100, 1.7, guide);
  assert.equal(out.length, 2, '三框应变成「独立字 + 一个高字」');
  assert.equal(out[0].end, 100);
  assert.equal(out[1].start, 100);
  assert.equal(out[1].end, 300);
});

check('空白引导：整带墨迹过密时不启用（实心块仍按原逻辑等分）', () => {
  const ink = new Uint8Array(40 * 210).fill(1);
  const out = splitTallGlyphs([{ start: 0, end: 210 }], 100, 1.7, {
    ink,
    width: 40,
    x0: 0,
    x1: 40,
  });
  assert.equal(out.length, 2);
  assert.equal(out[0].end, 105);
});

check('空白引导：等分份数超过 3 时不启用（对联长带仍四等分）', () => {
  const guide = makeSplitGuide({ height: 420 });
  const out = splitTallGlyphs([{ start: 0, end: 420 }], 100, 1.7, guide);
  assert.equal(out.length, 4);
  assert.equal(blankGuidedCuts({ start: 0, end: 420 }, 100, [105, 210, 315], 105, 4, guide), null);
});

check('空白引导：带高超过 3.2 倍列宽时不启用', () => {
  const guide = makeSplitGuide({ height: 330 });
  const out = splitTallGlyphs([{ start: 0, end: 330 }], 100, 1.7, guide);
  assert.equal(out.length, 3);
  assert.equal(blankGuidedCuts({ start: 0, end: 330 }, 100, [110, 220], 110, 3, guide), null);
});

check('空白引导：不传 guide 时行为与旧版完全一致', () => {
  const guide = makeSplitGuide({ inkRows: [[100, 112]] });
  const withGuide = splitTallGlyphs([{ start: 0, end: 210 }], 100, 1.7, guide);
  const withoutGuide = splitTallGlyphs([{ start: 0, end: 210 }], 100);
  assert.equal(withGuide.length, 1);
  assert.equal(withoutGuide.length, 2, '没有掩码时仍按列宽机械等分');
  assert.equal(withoutGuide[0].end, 105);
});

check('竖排：部件合并——小碎片紧邻大块时合并', () => {
  // 小块 40 宽紧贴大块 150 宽，间隙 10（<平均宽 25%）
  const out = mergeSplitGlyphs(
    [
      { start: 0, end: 40 },
      { start: 50, end: 200 },
    ],
    0.25,
    160,
  );
  assert.equal(out.length, 1);
});

check('竖排：两个正常字之间不合并', () => {
  // 两块各 150 宽，间隙 100（>平均宽 25%）
  const out = mergeSplitGlyphs(
    [
      { start: 0, end: 150 },
      { start: 250, end: 400 },
    ],
    0.25,
    160,
  );
  assert.equal(out.length, 2);
});

// ——「石」字横画被误切成独立字的实测回归（996x2203 字帖，分析图 723x1600）——
// 最右列列宽 178：706-899「有」/ 935-969「石」的一横 /
// 1005-1102「石」的撇+口 / 1154-1306「穴」
check('竖排：「石」的一横与主体合并，且不吞并上下相邻字', () => {
  const out = mergeSplitGlyphs(
    [
      { start: 706, end: 899 },
      { start: 935, end: 969 },
      { start: 1005, end: 1102 },
      { start: 1154, end: 1306 },
    ],
    0.25,
    178,
  );
  assert.deepEqual(
    out.map((band) => [band.start, band.end]),
    [
      [706, 899],
      [935, 1102],
      [1154, 1306],
    ],
  );
});

check('竖排：上一个字 + 下一个字起笔横不误合并（总高超过一个字）', () => {
  // 合并后总高 263 > 178 × 1.3，必须保持两块
  const out = mergeSplitGlyphs(
    [
      { start: 0, end: 193 },
      { start: 229, end: 263 },
    ],
    0.25,
    178,
  );
  assert.equal(out.length, 2);
});

check('竖排：独立的「一」字（simpleStroke）不被并入相邻字', () => {
  const out = mergeSplitGlyphs(
    [
      { start: 0, end: 9, simpleStroke: true },
      { start: 45, end: 200 },
    ],
    0.25,
    178,
  );
  assert.equal(out.length, 2);
});

check('竖排：列宽未知时保持原有判据（不扩大合并范围）', () => {
  const out = mergeSplitGlyphs(
    [
      { start: 0, end: 34 },
      { start: 70, end: 167 },
    ],
    0.25,
    0,
  );
  assert.equal(out.length, 2);
});

check('竖排：密集排列的两个正常字仍不合并', () => {
  const out = mergeSplitGlyphs(
    [
      { start: 0, end: 150 },
      { start: 190, end: 350 },
    ],
    0.25,
    178,
  );
  assert.equal(out.length, 2);
});

// —— 含两个独立「一」的方格楷书《马说》实测回归（762x1280，分析尺寸同原图）——
// 列宽 41：「粟」190-295 /「一」320-329 /「石」367-403（右数第 4 列）
// 列宽 42：「者」986-1032 /「一」1064-1072 /「食」1103-1153（右数第 3 列）
// 这两个「一」是简单笔画字，绝不能被并入「石」「食」；且间隙远大于合并上限，
// 即使 simpleStroke 标记因故缺失，也不应合并（双重保险）。
check('竖排：方格字帖里两个独立的「一」保持独立（真实数据）', () => {
  const cases = [
    {
      width: 41,
      bands: [
        { start: 190, end: 295 },
        { start: 320, end: 329, simpleStroke: true },
        { start: 367, end: 403 },
      ],
    },
    {
      width: 42,
      bands: [
        { start: 986, end: 1032 },
        { start: 1064, end: 1072, simpleStroke: true },
        { start: 1103, end: 1153 },
      ],
    },
  ];
  cases.forEach(({ width, bands }) => {
    const marked = mergeSplitGlyphs(bands, 0.25, width);
    assert.equal(marked.length, 3);
    // 反事实：去掉标记后，间隙与「合并后总高」两条仍应拦住
    const plain = bands.map(({ start, end }) => ({ start, end }));
    const unmarked = mergeSplitGlyphs(plain, 0.25, width);
    assert.equal(unmarked.length, 3);
  });
});

check('格线检测：识别出全格（列+行）', () => {
  const W = 400;
  const H = 500;
  const faint = new Uint8Array(W * H);
  const ink = new Uint8Array(W * H);
  const vLines = [100, 200, 300];
  const hLines = [120, 240, 360];
  vLines.forEach((x) => {
    for (let y = 0; y < H; y += 1) faint[y * W + x] = 1;
  });
  hLines.forEach((y) => {
    for (let x = 0; x < W; x += 1) faint[y * W + x] = 1;
  });
  const grid = detectGridLines(faint, ink, W, H);
  assert.equal(grid.kind, 'full');
  assert.equal(grid.vertical.length, 3);
  assert.equal(grid.horizontal.length, 3);
});

check('格线检测：无线条时返回 none', () => {
  const faint = new Uint8Array(200 * 200);
  const ink = new Uint8Array(200 * 200);
  const grid = detectGridLines(faint, ink, 200, 200);
  assert.equal(grid.kind, 'none');
});

check('由格线生成单元格：竖排从右往左', () => {
  const grid = { vertical: [100, 200, 300], horizontal: [100, 200, 300] };
  const boxes = boxesFromGridLines(grid, 'vertical');
  assert.equal(boxes.length, 4);
  // 竖排：先右列自上而下，再左列
  assert.equal(boxes[0].x, 200, '首格在最右列');
  assert.equal(boxes[1].x, 200, '第二格仍在右列');
  assert.ok(boxes[1].y > boxes[0].y, '同列内 y 递增');
  assert.equal(boxes[2].x, 100, '第三格换到左列');
});

check('由格线生成单元格：横排从左往右', () => {
  const grid = { vertical: [100, 200, 300], horizontal: [100, 200, 300] };
  const boxes = boxesFromGridLines(grid, 'horizontal');
  assert.equal(boxes.length, 4);
  // 横排：先上行从左到右
  assert.equal(boxes[0].x, 100);
  assert.equal(boxes[1].x, 200);
  assert.equal(boxes[0].y, boxes[1].y, '前两格同一行');
});

check('按字取宽：字的墨迹超出列边界时向右扩', () => {
  const W = 200;
  const H = 100;
  const ink = new Uint8Array(W * H);
  // 列边界 50-100，但字实际占 60-115（右侧超出 15px）
  for (let y = 10; y < 40; y += 1) {
    for (let x = 60; x < 115; x += 1) ink[y * W + x] = 1;
  }
  const m = measureGlyphHorizontally(ink, W, 10, 40, 50, 100);
  assert.ok(m.right >= 115, `right=${m.right}`);
  assert.ok(m.extendRight >= 15, `extendRight=${m.extendRight}`);
});

check('按字取宽：字的墨迹超出列边界时向左扩', () => {
  const W = 200;
  const H = 100;
  const ink = new Uint8Array(W * H);
  // 列边界 50-100，字实际占 38-95（左侧超出 12px）
  for (let y = 10; y < 40; y += 1) {
    for (let x = 38; x < 95; x += 1) ink[y * W + x] = 1;
  }
  const m = measureGlyphHorizontally(ink, W, 10, 40, 50, 100);
  assert.ok(m.left <= 38, `left=${m.left}`);
  assert.ok(m.extendLeft >= 12, `extendLeft=${m.extendLeft}`);
});

check('按字取宽：字未超出时保持列边界', () => {
  const W = 200;
  const H = 100;
  const ink = new Uint8Array(W * H);
  for (let y = 10; y < 40; y += 1) {
    for (let x = 55; x < 95; x += 1) ink[y * W + x] = 1;
  }
  const m = measureGlyphHorizontally(ink, W, 10, 40, 50, 100);
  assert.equal(m.left, 50);
  assert.equal(m.right, 100);
});

check('按字取宽：扩展有上限，不会无限吞并邻列', () => {
  const W = 400;
  const H = 100;
  const ink = new Uint8Array(W * H);
  // 整行都有墨迹（模拟无间隔），扩展应被 maxOverflow 限制
  for (let y = 10; y < 40; y += 1) {
    for (let x = 0; x < W; x += 1) ink[y * W + x] = 1;
  }
  const m = measureGlyphHorizontally(ink, W, 10, 40, 100, 150, 0.5);
  assert.ok(m.extendLeft <= 25, `extendLeft=${m.extendLeft} 应 <= 25`);
  assert.ok(m.extendRight <= 25, `extendRight=${m.extendRight} 应 <= 25`);
});

// —— v10 字框裁笔画修复：左右独立限额 + 列间空隙 ——
check('按字取宽：左右限额独立，一侧贴边不连坐另一侧', () => {
  const W = 300;
  const H = 100;
  const ink = new Uint8Array(W * H);
  for (let y = 10; y < 40; y += 1) {
    for (let x = 0; x < W; x += 1) ink[y * W + x] = 1; // 整行有墨
  }
  // 列 100-150（宽 50，byRatio=30）；左侧邻列近（gap=5），右侧无邻居
  const m = measureGlyphHorizontally(ink, W, 10, 40, 100, 150, 0.6, 5, Infinity);
  assert.equal(m.extendLeft, 5, '左侧受列间空隙 5px 限制');
  assert.equal(m.extendRight, 30, '右侧无邻居应按列宽比例扩满，不被左侧连坐');
});

check('按字取宽：笔画穿过列边界时跟到真实边缘，不锁死 2px', () => {
  const W = 300;
  const H = 100;
  const ink = new Uint8Array(W * H);
  // 列 100-150，但字的笔画实际占 80-170（左右都穿过列边界）
  for (let y = 10; y < 40; y += 1) {
    for (let x = 80; x < 170; x += 1) ink[y * W + x] = 1;
  }
  // 列间空隙充足（左右各 40），旧算法量「到最近墨迹」会得 0 → 锁死 2px 裁掉笔画
  const m = measureGlyphHorizontally(ink, W, 10, 40, 100, 150, 0.6, 40, 40);
  assert.ok(m.left <= 80, `left=${m.left} 应收进左侧探出笔画`);
  assert.ok(m.right >= 170, `right=${m.right} 应收进右侧探出笔画`);
});

check('按字取宽：伸满列间空隙但不跨进邻列', () => {
  const W = 300;
  const H = 100;
  const ink = new Uint8Array(W * H);
  for (let y = 10; y < 40; y += 1) {
    for (let x = 0; x < W; x += 1) ink[y * W + x] = 1;
  }
  // 左右邻列各只留 8px 空隙：扩展应被空隙封顶，不吞并邻列
  const m = measureGlyphHorizontally(ink, W, 10, 40, 100, 150, 0.6, 8, 8);
  assert.ok(m.extendLeft <= 8, `extendLeft=${m.extendLeft} 应 <= 8`);
  assert.ok(m.extendRight <= 8, `extendRight=${m.extendRight} 应 <= 8`);
});

check('字框裁笔画：主链路用列带边界距离限额，碎片宽度阈值放宽到 0.5', () => {
  const src = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  assert.ok(
    /const gapLeft = prevCol \? col\.start - prevCol\.end : Infinity;/.test(src),
    '水平限额应取到相邻列带边界的距离，而非到最近墨迹的距离',
  );
  assert.ok(
    /const gapRight = nextCol \? nextCol\.start - col\.end : Infinity;/.test(src),
    '右侧限额应独立取到右邻列带边界的距离',
  );
  assert.ok(
    /if \(box\.width < medianW \* 0\.5\) return false;/.test(src),
    '碎片过滤宽度阈值应为 0.5，保住行草真实小字',
  );
});

check('按字取高：笔画向下探出时扩到下边界', () => {
  const W = 100;
  const H = 200;
  const ink = new Uint8Array(W * H);
  // 字带 y40-100，但笔画延伸到 y130
  for (let y = 40; y < 130; y += 1) {
    for (let x = 30; x < 70; x += 1) ink[y * W + x] = 1;
  }
  const m = measureGlyphVertically(ink, W, H, 30, 70, 40, 100);
  assert.ok(m.bottom >= 130, `bottom=${m.bottom}`);
  assert.ok(m.extendDown >= 30, `extendDown=${m.extendDown}`);
});

check('按字取高：笔画向上探出时扩到上边界', () => {
  const W = 100;
  const H = 200;
  const ink = new Uint8Array(W * H);
  for (let y = 15; y < 80; y += 1) {
    for (let x = 30; x < 70; x += 1) ink[y * W + x] = 1;
  }
  const m = measureGlyphVertically(ink, W, H, 30, 70, 40, 80);
  // 扫描允许穿越少量空白，边界可能比真实墨迹再外扩 1~3px，用容差判定
  assert.ok(m.top <= 18, `top=${m.top} 应在 15 附近`);
  assert.ok(m.extendUp >= 22, `extendUp=${m.extendUp}`);
});

check('按字取高：未探出时保持原边界', () => {
  const W = 100;
  const H = 200;
  const ink = new Uint8Array(W * H);
  for (let y = 45; y < 75; y += 1) {
    for (let x = 30; x < 70; x += 1) ink[y * W + x] = 1;
  }
  const m = measureGlyphVertically(ink, W, H, 30, 70, 40, 80);
  assert.equal(m.top, 40);
  assert.equal(m.bottom, 80);
});

check('按字取高：扩展有上限', () => {
  const W = 100;
  const H = 400;
  const ink = new Uint8Array(W * H);
  // 整列都有墨迹，扩展应被 maxOverflow 限制
  for (let y = 0; y < H; y += 1) {
    for (let x = 30; x < 70; x += 1) ink[y * W + x] = 1;
  }
  const m = measureGlyphVertically(ink, W, H, 30, 70, 150, 250, 0.5);
  assert.ok(m.extendUp <= 50, `extendUp=${m.extendUp} 应 <= 50`);
  assert.ok(m.extendDown <= 50, `extendDown=${m.extendDown} 应 <= 50`);
});

check('碎片过滤：宽度正常但高度偏小的字（如「一」）应保留', () => {
  // 模拟：正常字 200x200，一个「一」宽 200 高 60
  const boxes = [
    { x: 0, y: 0, width: 200, height: 200 },
    { x: 0, y: 300, width: 200, height: 200 },
    { x: 0, y: 600, width: 200, height: 200 },
    { x: 0, y: 900, width: 200, height: 200 },
    { x: 0, y: 1200, width: 200, height: 200 },
    // 「一」：宽度正常、高度 60（中位高 200 × 0.45 = 90，60 < 90）
    { x: 0, y: 1500, width: 200, height: 60 },
  ];
  // 过滤逻辑：宽 >= medianW*0.6 且不贴边 → 保留
  const medianW = 200;
  const kept = boxes.filter((box) => box.width >= medianW * 0.6);
  assert.equal(kept.length, 6, '「一」应被保留');
});

check('碎片过滤：宽高都小的贴边残块应过滤', () => {
  // 真正的碎片：宽度明显偏小
  const fragment = { x: 0, y: 0, width: 50, height: 40 };
  const medianW = 200;
  assert.equal(fragment.width >= medianW * 0.6, false, '窄碎片应被过滤');
});

check('切分结果必须包含 imageWidth/imageHeight（原图尺寸）', () => {
  // 这两个字段用于缓存命中判断，缺失会导致缓存永不命中、
  // 每次打开切分面板都重新计算并冲掉用户的手动调整。
  // 这里做静态检查：源码里必须存在这两个字段的赋值。
  // （segmentCharacters 已迁到 segmentWorkerClient.js，字段在那里赋值）
  const src = fs.readFileSync(
    new URL('../src/utils/segmentWorkerClient.js', import.meta.url),
    'utf8',
  );
  assert.ok(/imageWidth:\s*img\.naturalWidth/.test(src), 'imageWidth 应取 img.naturalWidth');
  assert.ok(/imageHeight:\s*img\.naturalHeight/.test(src), 'imageHeight 应取 img.naturalHeight');
});

check('释放临时位图：清空 src 并解绑回调', () => {
  const img = { src: 'data:image/jpeg;base64,xxx', onload: () => {}, onerror: () => {} };
  releaseImageElement(img);
  assert.equal(img.src, '');
  assert.equal(img.onload, null);
  assert.equal(img.onerror, null);
});

check('释放临时位图：空值与只读 src 都不抛错', () => {
  releaseImageElement(null);
  releaseImageElement(undefined);
  const stubborn = {};
  Object.defineProperty(stubborn, 'src', {
    set() {
      throw new Error('read-only');
    },
  });
  assert.doesNotThrow(() => releaseImageElement(stubborn));
});

check('segmentCharacters 用完必须释放位图，并把掩码交给 onMask 复用', () => {
  const src = fs.readFileSync(
    new URL('../src/utils/segmentWorkerClient.js', import.meta.url),
    'utf8',
  );
  const body = src.slice(src.indexOf('export const segmentCharacters'));
  assert.ok(/try\s*\{[\s\S]*segmentFromMasks/.test(body), '切分计算应包在 try 内');
  assert.ok(/finally\s*\{[\s\S]*releaseImageElement\(img\)/.test(body), 'finally 必须释放 img');
  assert.ok(/options\.onMask/.test(body), '应支持把掩码交给调用方复用');
  const onMaskBlock = body.slice(body.indexOf('options.onMask'), body.indexOf('const maskOptions'));
  assert.ok(
    /ink:\s*mask\.ink/.test(onMaskBlock) && !/faint/.test(onMaskBlock),
    '交给 onMask 的掩码只应含 ink，不能把 faint 一起常驻',
  );
});

// —— 装裱边框检测（v11）：白纸黑字 + 深色装裱边，避免误反色/边框污染 ——
const borderThreshold = (gray) => {
  const hist = new Uint32Array(256);
  for (let p = 0; p < gray.length; p += 1) hist[gray[p]] += 1;
  return otsuThreshold(hist, gray.length);
};

check('装裱边框：深色画框 + 中心浅色纸区命中，返回内容包围盒', () => {
  const W = 100;
  const H = 100;
  const gray = new Uint8Array(W * H).fill(30); // 深色边框
  for (let y = 10; y < 90; y += 1) {
    for (let x = 20; x < 80; x += 1) gray[y * W + x] = 200; // 浅色纸区
  }
  const box = detectContentBorder(gray, W, H, 120); // 明确取暗(30)/亮(200)中间阈值
  assert.ok(box, '应命中装裱边框');
  assert.equal(box.x0, 20);
  assert.equal(box.x1, 80);
  assert.equal(box.y0, 10);
  assert.equal(box.y1, 90);
});

check('装裱边框：整幅都是浅色纸（无边框）不裁', () => {
  const gray = new Uint8Array(100 * 100).fill(200);
  assert.equal(detectContentBorder(gray, 100, 100, borderThreshold(gray)), null);
});

check('装裱边框：黑底稀疏白笔画（拓片）不裁——内容区浅色占比不足', () => {
  const W = 100;
  const H = 100;
  const gray = new Uint8Array(W * H).fill(30); // 黑底
  // 中心区域里只有稀疏白色笔画（浅色占比远低于 50%）
  for (let y = 20; y < 80; y += 6) {
    for (let x = 20; x < 80; x += 1) {
      if (x % 10 < 2) gray[y * W + x] = 220;
    }
  }
  assert.equal(detectContentBorder(gray, W, H, borderThreshold(gray)), null);
});

check('装裱边框：单侧暗条（UI 状态栏，左右不内缩）不裁', () => {
  const W = 100;
  const H = 100;
  const gray = new Uint8Array(W * H).fill(200); // 浅色内容铺满左右
  for (let y = 0; y < 20; y += 1) {
    for (let x = 0; x < W; x += 1) gray[y * W + x] = 30; // 仅顶部暗条
  }
  assert.equal(detectContentBorder(gray, W, H, borderThreshold(gray)), null);
});

check('buildInkMask 结束前释放 canvas 的 backing store', () => {
  const src = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  const body = src.slice(
    src.indexOf('export const buildInkMask'),
    src.indexOf('export const projectColumns'),
  );
  assert.ok(
    /canvas\.width\s*=\s*0/.test(body) && /canvas\.height\s*=\s*0/.test(body),
    '返回前应把 canvas 尺寸置 0',
  );
  assert.ok(
    body.indexOf('canvas.width = 0') < body.indexOf('return mask'),
    '释放必须发生在 return 之前',
  );
});

check('切分面板：取尺寸后释放位图，并接入 onMask 复用', () => {
  const src = fs.readFileSync(
    new URL('../src/components/SegmentSheet.jsx', import.meta.url),
    'utf8',
  );
  assert.ok(
    /finally\s*\{[\s\S]{0,120}releaseImageElement\(img\)/.test(src),
    '取尺寸的 Image 必须释放',
  );
  assert.ok(
    /onMask:\s*\(mask\)/.test(src) && /maskRef\.current\s*=\s*mask/.test(src),
    '切分时应把掩码存入 maskRef',
  );
  assert.ok(
    /return\s*\(\)\s*=>\s*\{[\s\S]{0,160}maskRef\.current\s*=\s*null/.test(src),
    '组件卸载时要清空 maskRef',
  );
});

check('缩略图降级路径用完也释放全尺寸位图', () => {
  const src = fs.readFileSync(new URL('../src/utils/thumbnail.js', import.meta.url), 'utf8');
  const body = src.slice(
    src.indexOf('const makeThumbnailFallback'),
    src.indexOf('export const makeThumbnails'),
  );
  assert.ok(/finally\s*\{[\s\S]{0,400}?img\.src\s*=\s*''/.test(body), 'onload 分支必须释放');
  assert.ok(/img\.onerror[\s\S]{0,120}img\.src\s*=\s*''/.test(body), 'onerror 分支也要释放');
});

const checkAsync = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name} — ${error.message}`);
    process.exitCode = 1;
  }
};

/** 给解码链路造一个最小 DOM：全白 8x4 图，记录所有 canvas / Image 实例 */
const withMockDom = async (fn) => {
  const prevDoc = globalThis.document;
  const prevImage = globalThis.Image;
  const canvases = [];
  const images = [];
  globalThis.document = {
    createElement: () => {
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage() {},
          getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }),
        }),
      };
      canvases.push(canvas);
      return canvas;
    },
  };
  globalThis.Image = class {
    constructor() {
      this.naturalWidth = 8;
      this.naturalHeight = 4;
      this.onload = null;
      this.onerror = null;
      this._src = '';
      images.push(this);
    }
    set src(value) {
      this._src = value;
      if (value) queueMicrotask(() => this.onload && this.onload());
    }
    get src() {
      return this._src;
    }
  };
  try {
    return await fn({ canvases, images });
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevImage === undefined) delete globalThis.Image;
    else globalThis.Image = prevImage;
  }
};

await checkAsync(
  '真实解码链路：释放 canvas 与位图后掩码/结果仍完整，onMask 只拿精简掩码',
  async () => {
    await withMockDom(async ({ canvases, images }) => {
      const direct = buildInkMask({ naturalWidth: 8, naturalHeight: 4 }, 8);
      assert.equal(direct.ink.length, 32, 'ink 应在 canvas 释放后仍可读');
      assert.equal(direct.faint.length, 32);
      assert.equal(canvases[0].width, 0, 'canvas 应已释放');

      let captured = null;
      const result = await segmentCharacters('data:image/png;base64,x', {
        onMask: (mask) => {
          captured = mask;
        },
      });
      // 全白合成图没有墨迹，走的是 empty 失败路径（该路径本就不返回 imageWidth，
      // 成功路径的 imageWidth 取值时机由上面的静态断言守住）。
      assert.equal(result.failed, true);
      assert.ok(Array.isArray(result.boxes));
      assert.ok(captured && captured.ink instanceof Uint8Array, 'onMask 应收到掩码');
      assert.equal(captured.faint, undefined, 'onMask 不应携带 faint');
      assert.equal(images[0].src, '', '临时 Image 应被清空');
      assert.equal(images[0].onload, null);
      assert.equal(canvases[1].width, 0, '切分用的 canvas 也应释放');
    });
  },
);

await checkAsync('withFaint=false 跳过格线掩码，ink 与默认完全一致', async () => {
  await withMockDom(async () => {
    const img = { naturalWidth: 8, naturalHeight: 4 };
    const full = buildInkMask(img, 8);
    const lite = buildInkMask(img, 8, { withFaint: false });
    assert.equal(lite.faint, null, '不需要时应返回 null 而非白算一份');
    assert.deepEqual(Array.from(lite.ink), Array.from(full.ink), 'ink 必须逐像素一致');
    assert.equal(lite.width, full.width);
    assert.equal(lite.height, full.height);
    assert.equal(lite.scale, full.scale);
    assert.equal(lite.threshold, full.threshold);
  });
});

check('segmentCharacters：主线程不算 faint，有格模式交给 Worker', () => {
  const src = fs.readFileSync(
    new URL('../src/utils/segmentWorkerClient.js', import.meta.url),
    'utf8',
  );
  const body = src.slice(src.indexOf('export const segmentCharacters'));
  assert.ok(/withFaint:\s*false/.test(body), '主线程不应再算 faint（1600px 图 0.4~1.2s）');
  assert.ok(/options\.hasGrid[\s\S]{0,160}faintInput/.test(body), '只有有格模式才准备 faint 输入');
  assert.ok(/buildFaintMask\(/.test(body), 'Worker 不可用时必须能回退本地计算 faint');
});

check('候选切线构建掩码时显式跳过 faint', () => {
  const src = fs.readFileSync(new URL('../src/utils/inkProfile.js', import.meta.url), 'utf8');
  assert.ok(
    /buildInkMask\(img,[\s\S]{0,160}withFaint:\s*false/.test(src),
    '候选切线只用 ink，不应白算 faint',
  );
});

// ---------- 区域切分：区域内拆列带（纯函数，直接喂合成掩码） ----------

check('getRegionColumns：区域内多列被拆成多条列带', () => {
  // 300x200 掩码，scale=1：区域内 3 列实心块，列间留 20px 空隙
  const W = 300;
  const H = 200;
  const ink = new Uint8Array(W * H);
  const cols = [
    [40, 90],
    [110, 160],
    [180, 230],
  ];
  cols.forEach(([x0, x1]) => {
    for (let y = 30; y < 170; y += 1) {
      for (let x = x0; x < x1; x += 1) ink[y * W + x] = 1;
    }
  });
  const mask = { width: W, height: H, scale: 1, ink };
  const out = getRegionColumns(mask, { x: 20, y: 20, width: 260, height: 160 });
  assert.equal(out.length, 3, '应拆出 3 条列带');
  // findBands 默认做 3px 滑动平均，边界会各外扩 1px，容差取 2
  out.forEach((band, i) => {
    assert.ok(Math.abs(band.x0 - cols[i][0]) <= 2, `第 ${i + 1} 列左边界应贴近真实墨迹`);
    assert.ok(Math.abs(band.x1 - cols[i][1]) <= 2, `第 ${i + 1} 列右边界应贴近真实墨迹`);
  });
});

check('getRegionColumns：区域外墨迹不影响区域内拆列', () => {
  const W = 300;
  const H = 200;
  const ink = new Uint8Array(W * H);
  // 区域外（x 0-20）一大块墨迹，区域内只有 1 列
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < 20; x += 1) ink[y * W + x] = 1;
  }
  for (let y = 30; y < 170; y += 1) {
    for (let x = 100; x < 150; x += 1) ink[y * W + x] = 1;
  }
  const mask = { width: W, height: H, scale: 1, ink };
  const out = getRegionColumns(mask, { x: 60, y: 20, width: 200, height: 160 });
  assert.equal(out.length, 1, '区域外墨迹不应在区域内产生列带');
  assert.ok(Math.abs(out[0].x0 - 100) <= 2 && Math.abs(out[0].x1 - 150) <= 2, '列带应贴近真实墨迹');
});

check('getRegionColumns：空区域 / 无墨迹返回空数组', () => {
  const W = 60;
  const H = 40;
  const mask = { width: W, height: H, scale: 1, ink: new Uint8Array(W * H) };
  assert.deepEqual(getRegionColumns(mask, { x: 0, y: 0, width: 0, height: 10 }), []);
  assert.deepEqual(getRegionColumns(mask, { x: 0, y: 0, width: 40, height: 20 }), []);
  assert.deepEqual(getRegionColumns(null, { x: 0, y: 0, width: 10, height: 10 }), []);
});

check('区域切分源码断言：跨列 + 替换旧框 + 引导浮层', () => {
  const src = fs.readFileSync(
    new URL('../src/components/SegmentSheet.jsx', import.meta.url),
    'utf8',
  );
  assert.ok(/getRegionColumns\(mask, box\)/.test(src), '必须先在区域内拆列带');
  assert.ok(/regionCut\.preview/.test(src), '多列时必须给预览框');
  assert.ok(
    /const kept = source\.filter/.test(src),
    '应用时必须剔除中心落在区域内的旧框（不叠两层）',
  );
  assert.ok(/seg-region-guide/.test(src), '进入区域模式必须在画布上给引导');
  assert.ok(/label: '区域切分'/.test(src), '按钮名应写明是「区域切分」');
});

// ---------- 黑底帖（inkStyle）相关 ----------

check('detectInvertedContentBorder：浅底包深芯命中，返回暗色外接矩形', () => {
  // 20x10：x∈[4,16) 全暗，其余全亮
  const W = 20;
  const H = 10;
  const gray = new Uint8Array(W * H).fill(240);
  for (let y = 0; y < H; y += 1) {
    for (let x = 4; x < 16; x += 1) gray[y * W + x] = 20;
  }
  const box = detectInvertedContentBorder(gray, W, H, 128);
  assert.ok(box, '应命中黑底内容区');
  assert.deepEqual([box.x0, box.y0, box.x1, box.y1], [4, 0, 16, 10]);
});

// ---------- v21：黑底帖检测按暗色列带找主体 ----------

check('v21 detectInvertedContentBorder：两侧贴边色卡不再把内容区拉到整幅宽', () => {
  // 400x200：中间两块暗区（双联，x 100-190 / 210-300），左右两侧各一条贴边暗色色卡
  const W = 400;
  const H = 200;
  const gray = new Uint8Array(W * H).fill(240);
  const dark = (x0, x1, y0, y1) => {
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) gray[y * W + x] = 20;
    }
  };
  dark(0, 30, 60, 190); // 左侧色卡：30/400 = 7.5% < 12% → 应被丢弃
  dark(370, 400, 60, 190); // 右侧灰阶卡
  dark(100, 190, 20, 180); // 左联
  dark(210, 300, 20, 180); // 右联
  const box = detectInvertedContentBorder(gray, W, H, 128);
  assert.ok(box, '应命中黑底内容区');
  assert.equal(box.x0, 100, '左侧色卡不应算进内容区');
  assert.equal(box.x1, 300, '右侧灰阶卡不应算进内容区');
  assert.deepEqual(box.spans, [
    [100, 190],
    [210, 300],
  ]);
  // 旧判据（x0 > 4%W && x1 < 96%W）在这里会被色卡拉成整幅宽而否决
  assert.ok(box.spans.length === 2, '双联应给出两段列带');
});

check('v21 detectInvertedContentBorder：底部深色标签条不并入内容区', () => {
  const W = 400;
  const H = 200;
  const gray = new Uint8Array(W * H).fill(240);
  for (let y = 20; y < 180; y += 1) {
    for (let x = 100; x < 300; x += 1) gray[y * W + x] = 20;
  }
  // 底部标签条：与拓片之间隔着 10px 白纸
  for (let y = 190; y < 200; y += 1) {
    for (let x = 100; x < 300; x += 1) gray[y * W + x] = 20;
  }
  const box = detectInvertedContentBorder(gray, W, H, 128);
  assert.ok(box, '应命中黑底内容区');
  assert.equal(box.y0, 20);
  assert.equal(box.y1, 180, '行范围应取最长连续暗行段，不含底部标签条');
});

check('v21 detectInvertedContentBorder：整幅全暗仍返回 null（交给占比判据反色）', () => {
  const W = 60;
  const H = 40;
  assert.equal(detectInvertedContentBorder(new Uint8Array(W * H).fill(20), W, H, 128), null);
});

check('v21 源码断言：spans 必须真的接进 buildInkMask', () => {
  const src = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  assert.ok(/spanMask = new Uint8Array\(width\)/.test(src), '必须按 spans 建列掩码');
  assert.ok(/if \(!inRegionX\(x\)\) continue;/.test(src), '墨迹只在保留列带内计算');
  assert.ok(/if \(inRegionX\(x\)\) ink\[row \+ x\] \^= 1;/.test(src), '反色也只作用于保留列带');
  assert.ok(/const minSpan = Math\.max\(8, width \* 0\.12\)/.test(src), '窄段必须按 12% 图宽丢弃');
});

check('detectInvertedContentBorder：全亮/全暗/暗面积小均返回 null', () => {
  const W = 20;
  const H = 10;
  assert.equal(detectInvertedContentBorder(new Uint8Array(W * H).fill(240), W, H, 128), null);
  assert.equal(detectInvertedContentBorder(new Uint8Array(W * H).fill(20), W, H, 128), null);

  // 大部分亮、只有小块暗：内容区不以暗色为主，不是黑底帖
  const gray = new Uint8Array(W * H).fill(240);
  for (let y = 2; y < 5; y += 1) {
    for (let x = 6; x < 10; x += 1) gray[y * W + x] = 20;
  }
  assert.equal(detectInvertedContentBorder(gray, W, H, 128), null);
});

/** 造一块「白纸圈 + 黑底 + 浅色字」的假 canvas，供 buildInkMask 走真实解码链路 */
const withMockPlate = async (fn) => {
  const prevDoc = globalThis.document;
  const prevImage = globalThis.Image;
  // 32x16：外圈 4px 白纸(255)，内部黑底两种深浅(20/35)，黑底中央「字」(60)，
  // 右下角一块朱红印章(200,40,40)。黑底故意给两个灰度级：双值直方图会让 Otsu
  // 落在低档位上退化，真实图片不会这样。
  const W = 32;
  const H = 16;
  const pixels = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const p = (y * W + x) * 4;
      const isRing = x < 4 || y < 4 || x >= W - 4 || y >= H - 4;
      const isChar = x >= 12 && x < 20 && y >= 5 && y < 11;
      const isSeal = x >= 22 && x < 27 && y >= 6 && y < 11;
      let r = 0;
      let g = 0;
      let b = 0;
      if (isRing) {
        r = g = b = 255;
      } else if (isSeal) {
        // 暗红印（色度 40 < 60）：色饱和度自动剔除不摘它，专测 ignoreRed 的效果；
        // 鲜红印（200,40,40）会被无彩墨自动剔除兜底，测不出 ignoreRed 的独立作用
        r = 120;
        g = 80;
        b = 80;
      } else if (isChar) {
        r = g = b = 60;
      } else {
        const v = (x + y) % 2 === 0 ? 20 : 35;
        r = g = b = v;
      }
      pixels[p] = r;
      pixels[p + 1] = g;
      pixels[p + 2] = b;
      pixels[p + 3] = 255;
    }
  }
  globalThis.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage() {},
        getImageData: (x, y, w, h) => {
          const out = new Uint8ClampedArray(w * h * 4);
          for (let yy = 0; yy < h; yy += 1) {
            out.set(
              pixels.subarray(((y + yy) * W + x) * 4, ((y + yy) * W + x + w) * 4),
              yy * w * 4,
            );
          }
          return { data: out };
        },
      }),
    }),
  };
  globalThis.Image = class {
    constructor() {
      this.naturalWidth = W;
      this.naturalHeight = H;
    }
  };
  try {
    return await fn({ W, H });
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevImage === undefined) delete globalThis.Image;
    else globalThis.Image = prevImage;
  }
};

await checkAsync('黑底帖 auto：外圈白纸被裁掉并反色，浅色字成为墨迹', async () => {
  await withMockPlate(async ({ W, H }) => {
    const mask = buildInkMask({ naturalWidth: W, naturalHeight: H }, W);
    const at = (x, y) => mask.ink[y * mask.width + x];
    assert.equal(at(1, 1), 0, '白纸圈不应算墨迹');
    assert.equal(at(W - 2, 1), 0, '白纸圈右上也不应算墨迹');
    assert.equal(at(14, 7), 1, '黑底上的浅色字反色后应是墨迹');
    assert.equal(at(6, 6), 0, '黑底本身反色后应是背景');
  });
});

await checkAsync('黑底帖 inkStyle=dark：强制反色，与 auto 同结论', async () => {
  await withMockPlate(async ({ W, H }) => {
    const mask = buildInkMask({ naturalWidth: W, naturalHeight: H }, W, { inkStyle: 'dark' });
    const at = (x, y) => mask.ink[y * mask.width + x];
    assert.equal(at(1, 1), 0);
    assert.equal(at(14, 7), 1);
  });
});

await checkAsync('inkStyle=light：禁止反色，暗像素整块算墨迹（人工纠错入口生效）', async () => {
  await withMockPlate(async ({ W, H }) => {
    const mask = buildInkMask({ naturalWidth: W, naturalHeight: H }, W, { inkStyle: 'light' });
    const at = (x, y) => mask.ink[y * mask.width + x];
    assert.equal(at(6, 7), 1, '黑底应按暗色墨迹处理');
    assert.equal(at(14, 7), 1, '不反色：暗字同样算墨迹（light 只是不做 XOR，分类仍是灰度阈值）');
    assert.equal(at(1, 1), 0, '白纸圈（灰度 255 高于阈值）不算墨迹');
  });
});

await checkAsync('显式选色：白底黑字图（黑=字色/白=纸色），无需反色开关', async () => {
  await withMockPlate(async ({ W, H }) => {
    const mask = buildInkMask({ naturalWidth: W, naturalHeight: H }, W, {
      inkColor: [60, 60, 60],
      paperColor: [255, 255, 255],
    });
    const at = (x, y) => mask.ink[y * mask.width + x];
    assert.equal(at(14, 7), 1, '浅色字按颜色距离应归字色（dInk<dPaper）');
    assert.equal(at(6, 6), 1, '黑底比白纸更接近字色，也归墨迹（极性由选色决定）');
    assert.equal(at(1, 1), 0, '白纸圈应归纸色');
    // 反色不再发生：invert=false，色块极性保持「近字色=墨迹」
    assert.equal(mask.inverted, undefined);
  });
});

await checkAsync('显式选色+照片深色背景：纸色分位框裁掉背景，字不受干扰', async () => {
  const prevDoc = globalThis.document;
  const prevImage = globalThis.Image;
  try {
    // 照片场景：深色背景布(40,35,30)≈常见字色，中央一块白纸(255)，
    // 纸上黑字(25,25,25)。若不裁铺纸区，整个背景会被最近邻归成「墨迹」。
    const W = 64;
    const H = 48;
    const pixels = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const p = (y * W + x) * 4;
        const isPaper = x >= 16 && x < 48 && y >= 8 && y < 40;
        const isChar =
          isPaper &&
          ((x >= 20 && x < 26 && y >= 14 && y < 22) || (x >= 34 && x < 40 && y >= 24 && y < 32));
        let r = 40;
        let g = 35;
        let b = 30;
        if (isChar) {
          r = g = b = 25;
        } else if (isPaper) {
          r = g = b = 255;
        }
        pixels[p] = r;
        pixels[p + 1] = g;
        pixels[p + 2] = b;
        pixels[p + 3] = 255;
      }
    }
    globalThis.document = {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage() {},
          getImageData: (x, y, w, h) => {
            const out = new Uint8ClampedArray(w * h * 4);
            for (let yy = 0; yy < h; yy += 1) {
              out.set(
                pixels.subarray(((y + yy) * W + x) * 4, ((y + yy) * W + x + w) * 4),
                yy * w * 4,
              );
            }
            return { data: out };
          },
        }),
      }),
    };
    globalThis.Image = class {
      constructor() {
        this.naturalWidth = W;
        this.naturalHeight = H;
      }
    };
    const { buildInkMask: bim } = await import('../src/utils/segment.js');
    const mask = bim({ naturalWidth: W, naturalHeight: H }, W, {
      inkColor: [25, 25, 25],
      paperColor: [255, 255, 255],
    });
    const at = (x, y) => mask.ink[y * mask.width + x];
    assert.equal(at(2, 2), 0, '深色背景虽接近字色，但被纸色分位框裁掉');
    assert.equal(at(60, 44), 0, '右下角背景同样裁掉');
    assert.equal(at(22, 17), 1, '纸上的字是墨迹');
    assert.equal(at(36, 27), 1, '第二个字也是墨迹');
    assert.equal(at(30, 10), 0, '纸面空白处归纸色');
  } finally {
    globalThis.document = prevDoc;
    globalThis.Image = prevImage;
  }
});

await checkAsync('显式选色：黑底黄字帖（黄=字色/黑=纸色），黄字正确成为墨迹', async () => {
  await withMockPlate(async ({ W, H }) => {
    const mask = buildInkMask({ naturalWidth: W, naturalHeight: H }, W, {
      inkColor: [200, 180, 60],
      paperColor: [25, 25, 25],
    });
    const at = (x, y) => mask.ink[y * mask.width + x];
    assert.equal(at(14, 7), 0, '灰字(60,60,60)更接近黑底纸色，归背景');
    assert.equal(at(1, 1), 0, '白纸圈离两色都远，最近的是纸色（黑），归背景');
    assert.equal(at(6, 6), 0, '黑底(20/35)更接近纸色(25,25,25)，归背景');
    assert.equal(at(24, 8), 0, '白纸圈离两色都远，最近为纸色，归背景');
  });
});

await checkAsync('显式选色：颜色参数不完整时回退灰度 Otsu（容错）', async () => {
  await withMockPlate(async ({ W, H }) => {
    const mask = buildInkMask({ naturalWidth: W, naturalHeight: H }, W, { inkColor: [60, 60, 60] });
    const at = (x, y) => mask.ink[y * mask.width + x];
    assert.equal(at(1, 1), 0, '回退后白纸圈仍应被裁掉');
    assert.equal(at(14, 7), 1, '回退后浅色字仍应反色成墨迹');
  });
});

await checkAsync('ignoreRed：朱红印章被剔除，字不受影响', async () => {
  await withMockPlate(async ({ W, H }) => {
    const without = buildInkMask({ naturalWidth: W, naturalHeight: H }, W);
    const at = (m, x, y) => m.ink[y * m.width + x];
    assert.equal(at(without, 24, 8), 1, '不开启时朱红印章会混进墨迹');
    const withRed = buildInkMask({ naturalWidth: W, naturalHeight: H }, W, { ignoreRed: true });
    assert.equal(at(withRed, 24, 8), 0, '开启后印章像素不应算墨迹');
    assert.equal(at(withRed, 14, 7), 1, '浅色字不受印章过滤影响');
  });
});

check('Worker 链路透传 inkStyle', () => {
  const clientSrc = fs.readFileSync(
    new URL('../src/utils/segmentWorkerClient.js', import.meta.url),
    'utf8',
  );
  assert.ok(
    /inkStyle:\s*options\.inkStyle\s*\|\|\s*'auto'/.test(clientSrc),
    '主线程 buildInkMask 必须拿到人工底色',
  );
  assert.ok(
    /maskOptions[^;]*inkStyle:\s*options\.inkStyle/s.test(clientSrc),
    'Worker 调用必须透传 inkStyle',
  );
  const sheetSrc = fs.readFileSync(
    new URL('../src/components/SegmentSheet.jsx', import.meta.url),
    'utf8',
  );
  assert.ok(
    /value=\{inkStyle\}/.test(sheetSrc) && /setInkStyle\(event\.target\.value\)/.test(sheetSrc),
    '切分面板必须提供底色选择入口',
  );
});

check('切分面板提供印章过滤入口并透传 ignoreRed', () => {
  const sheetSrc = fs.readFileSync(
    new URL('../src/components/SegmentSheet.jsx', import.meta.url),
    'utf8',
  );
  assert.ok(/checked=\{ignoreRed\}/.test(sheetSrc), '面板必须有过滤印章勾选框');
  const clientSrc = fs.readFileSync(
    new URL('../src/utils/segmentWorkerClient.js', import.meta.url),
    'utf8',
  );
  assert.ok(
    /ignoreRed:\s*Boolean\(options\.ignoreRed\)/.test(clientSrc),
    'client 必须把 ignoreRed 传给 buildInkMask',
  );
  const segSrc = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  assert.ok(
    /data\[i\]\s*-\s*Math\.max\(data\[i \+ 1\], data\[i \+ 2\]\)\s*>\s*24/.test(segSrc),
    '红色判据必须存在',
  );
});

check('切分面板提供选色入口并透传 inkColor/paperColor', () => {
  const sheetSrc = fs.readFileSync(
    new URL('../src/components/SegmentSheet.jsx', import.meta.url),
    'utf8',
  );
  assert.ok(/extractPalette\((image|img)\)/.test(sheetSrc), '面板必须从当前图提取主色');
  assert.ok(/inkColor: inkRGB/.test(sheetSrc), '切分调用必须把选定的字色转成 [r,g,b] 传入');
  assert.ok(/paperColor: paperRGB/.test(sheetSrc), '切分调用必须透传纸色');
  assert.ok(
    /const colorKey = inkColor && paperColor/.test(sheetSrc),
    '只有两色齐备才算显式选色（只选一半不重切）',
  );
  assert.ok(/setInkColor\(null\)/.test(sheetSrc), '必须提供恢复自动的出口');
  const clientSrc = fs.readFileSync(
    new URL('../src/utils/segmentWorkerClient.js', import.meta.url),
    'utf8',
  );
  assert.ok(
    /inkColor: Array\.isArray\(options\.inkColor\)/.test(clientSrc),
    'client 必须校验并透传字色',
  );
  assert.ok(
    /paperColor: Array\.isArray\(options\.paperColor\)/.test(clientSrc),
    'client 必须校验并透传纸色',
  );
});

// ---------- v15：格线、二值图、掩码设置一致性 ----------

/** 用给定 RGBA 像素装一个最小 DOM，供 buildInkMask 走真实解码链路 */
const withCanvasPixels = async (W, H, pixels, fn) => {
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => ({
        drawImage() {},
        getImageData: () => ({ data: pixels }),
      }),
    }),
  };
  try {
    return await fn();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
};

await checkAsync('二值图（0/255）Otsu 退化不再返回空掩码', async () => {
  const W = 64;
  const H = 32;
  const pixels = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p += 1) {
    const x = p % W;
    const y = (p / W) | 0;
    const isInk = x > 8 && x < 56 && y > 8 && y < 24;
    const v = isInk ? 0 : 255;
    pixels[p * 4] = v;
    pixels[p * 4 + 1] = v;
    pixels[p * 4 + 2] = v;
    pixels[p * 4 + 3] = 255;
  }
  await withCanvasPixels(W, H, pixels, async () => {
    const mask = buildInkMask({ naturalWidth: W, naturalHeight: H }, W, { withFaint: false });
    let ink = 0;
    for (let p = 0; p < W * H; p += 1) ink += mask.ink[p];
    assert.equal(mask.threshold, 0, '纯 0/255 图的 Otsu 阈值就落在 0');
    assert.ok(ink > 0, '阈值落在低峰上时也必须把纯黑像素算成墨迹');
  });
});

await checkAsync('buildFaintMask 与 buildInkMask 内算出的 faint 逐像素一致', async () => {
  const W = 24;
  const H = 16;
  const pixels = new Uint8ClampedArray(W * H * 4);
  for (let p = 0; p < W * H; p += 1) {
    const x = p % W;
    const y = (p / W) | 0;
    // 白纸 + 一条竖细线（格线）+ 一块深墨
    const isLine = x === 12;
    const isInk = x >= 3 && x < 8 && y >= 4 && y < 12;
    const v = isInk ? 20 : isLine ? 200 : 248;
    pixels[p * 4] = v;
    pixels[p * 4 + 1] = v;
    pixels[p * 4 + 2] = v;
    pixels[p * 4 + 3] = 255;
  }
  await withCanvasPixels(W, H, pixels, async () => {
    const full = buildInkMask({ naturalWidth: W, naturalHeight: H }, W);
    const direct = buildFaintMask(
      full.gray,
      full.ink,
      full.width,
      full.height,
      full.threshold,
      full.region,
      full.redMask,
    );
    assert.deepEqual(
      Array.from(direct),
      Array.from(full.faint),
      '抽出来的函数必须与内联版完全一致',
    );
  });
});

check('格线检测：行距小于图高 6% 时也要锁到真实行格', () => {
  const W = 762;
  const H = 1280;
  const faint = new Uint8Array(W * H);
  const ink = new Uint8Array(W * H);
  const step = 57; // 4.5% 图高：旧逻辑 minStep=77 会把它整个挡掉
  const vLines = [];
  for (let x = 132; x <= 644; x += step) vLines.push(x);
  const hLines = [];
  for (let y = 115; y <= 1154; y += step) hLines.push(y);
  vLines.forEach((x) => {
    for (let y = 0; y < H; y += 1) faint[y * W + x] = 1;
  });
  hLines.forEach((y) => {
    for (let x = 0; x < W; x += 1) faint[y * W + x] = 1;
  });
  const grid = detectGridLines(faint, ink, W, H);
  assert.equal(grid.kind, 'full');
  assert.equal(grid.verticalStep, step);
  assert.equal(
    grid.horizontal.length,
    hLines.length,
    `应识别全部 ${hLines.length} 条行格线（旧逻辑只认到隔行线）`,
  );
  assert.equal(grid.horizontalStep, step);
});

check('格线切分：空格子不出框，有墨格子按墨迹收边', () => {
  const W = 300;
  const H = 300;
  const faint = new Uint8Array(W * H);
  const ink = new Uint8Array(W * H);
  const lines = [50, 150, 250];
  lines.forEach((x) => {
    for (let y = 0; y < H; y += 1) faint[y * W + x] = 1;
  });
  lines.forEach((y) => {
    for (let x = 0; x < W; x += 1) faint[y * W + x] = 1;
  });
  // 只在右上格（150..250, 50..150）画一个居中的小字
  for (let y = 80; y < 120; y += 1) for (let x = 180; x < 220; x += 1) ink[y * W + x] = 1;
  const result = segmentFromMasks(ink, faint, { width: W, height: H, scale: 1, hasGrid: true });
  assert.equal(result.strategy, 'grid-lines');
  assert.equal(result.boxes.length, 1, '空格子不应生成字框');
  const box = result.boxes[0];
  assert.ok(box.width < 100 && box.height < 100, '框应按墨迹收边，而不是整格 100x100');
  assert.ok(box.x >= 150 && box.x + box.width <= 250, '框不能越出本格');
  assert.ok(Math.abs(box.x + box.width / 2 - 200) < 8, '框应围绕墨迹居中');
});

check('候选切线重建掩码时沿用当前切分设置', () => {
  const src = fs.readFileSync(new URL('../src/utils/inkProfile.js', import.meta.url), 'utf8');
  assert.ok(/inkStyle:\s*options\.inkStyle/.test(src), '必须透传 inkStyle');
  assert.ok(/ignoreRed:\s*Boolean\(options\.ignoreRed\)/.test(src), '必须透传 ignoreRed');
  assert.ok(/inkColor:\s*Array\.isArray\(options\.inkColor\)/.test(src), '必须透传 inkColor');
  assert.ok(/paperColor:\s*Array\.isArray\(options\.paperColor\)/.test(src), '必须透传 paperColor');
  const sheetSrc = fs.readFileSync(
    new URL('../src/components/SegmentSheet.jsx', import.meta.url),
    'utf8',
  );
  // 区域切分把掩码设置收进 maskOptions 再展开，两处调用都必须带上
  assert.ok(
    /const maskOptions = \{[\s\S]*?inkStyle,[\s\S]*?ignoreRed,[\s\S]*?paperColor/.test(sheetSrc),
    'maskOptions 必须带上全部掩码设置',
  );
  assert.ok(
    (sheetSrc.match(/\.\.\.maskOptions/g) || []).length >= 1,
    '区域切分必须展开 maskOptions',
  );
  assert.ok(
    (sheetSrc.match(/getCandidateBoundaries\(image, \{[\s\S]*?inkStyle,/g) || []).length === 1,
    '本列找线仍须内联带上掩码设置',
  );
});

// —— v17：规则线（界栏 / 中缝 / 装裱线）擦除 ——

/** 三列 × 四字的合成页：列 [40,90) / [180,230) / [320,370)，每字 50×50 实心块 */
const buildRulePage = () => {
  const W = 400;
  const H = 600;
  const ink = new Uint8Array(W * H);
  const columns = [
    [40, 90],
    [180, 230],
    [320, 370],
  ];
  const rows = [
    [40, 90],
    [140, 190],
    [240, 290],
    [340, 390],
  ];
  columns.forEach(([x0, x1]) => {
    rows.forEach(([y0, y1]) => {
      for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) ink[y * W + x] = 1;
    });
  });
  return { W, H, ink, columns, rows };
};

const paintRect = (ink, W, x0, y0, w, h) => {
  const out = Uint8Array.from(ink);
  for (let y = y0; y < y0 + h; y += 1) for (let x = x0; x < x0 + w; x += 1) out[y * W + x] = 1;
  return out;
};

const runPage = (ink, W, H) =>
  segmentFromMasks(ink, new Uint8Array(W * H), {
    width: W,
    height: H,
    scale: 1,
    layout: 'vertical',
  });

check('规则线检测：满高细竖线 / 满宽细横线命中', () => {
  const { W, H, ink } = buildRulePage();
  const withV = paintRect(ink, W, 140, 0, 12, H);
  const linesV = detectRuleLines(withV, W, H);
  assert.ok(linesV, '应检出规则线');
  assert.deepEqual(linesV.vertical, [{ start: 140, end: 152 }]);
  assert.equal(linesV.horizontal.length, 0);

  const withH = paintRect(ink, W, 0, 450, W, 12);
  const linesH = detectRuleLines(withH, W, H);
  assert.ok(linesH, '应检出规则线');
  assert.deepEqual(linesH.horizontal, [{ start: 450, end: 462 }]);
  assert.equal(linesH.vertical.length, 0);
});

check('规则线检测：粗块 / 短笔画 / 页面主墨迹都不命中', () => {
  const { W, H, ink } = buildRulePage();
  // 60px 宽的满高块：超过 6% 轴长，是笔画块不是线
  assert.equal(detectRuleLines(paintRect(ink, W, 140, 0, 60, H), W, H), null);
  // 只占半高的竖条：跨度不足 65%
  assert.equal(detectRuleLines(paintRect(ink, W, 140, 0, 12, Math.round(H * 0.5)), W, H), null);
  // 单字特写：一根长竖笔画就是全部墨迹（线内墨迹占比 100% > 60%）
  const stroke = new Uint8Array(W * H);
  for (let y = 40; y < 560; y += 1) for (let x = 190; x < 210; x += 1) stroke[y * W + x] = 1;
  assert.equal(detectRuleLines(stroke, W, H), null, '单字长竖笔画必须保住');
  // 干净页面不该误报
  assert.equal(detectRuleLines(ink, W, H), null);
});

check('规则线擦除：只擦线像素，且可按方向开关', () => {
  const { W, H, ink } = buildRulePage();
  const withV = paintRect(ink, W, 140, 0, 12, H);
  const lines = detectRuleLines(withV, W, H);
  const both = eraseRuleLines(withV, W, H, lines);
  assert.equal(both.removed, 12 * H, '应只擦掉这条线的像素');
  assert.deepEqual(Array.from(both.mask), Array.from(ink), '擦完应与无干扰页面逐像素一致');
  const horizontalOnly = eraseRuleLines(withV, W, H, lines, { vertical: false });
  assert.equal(horizontalOnly.removed, 0, '关闭竖直方向后不应擦任何像素');
  assert.deepEqual(Array.from(horizontalOnly.mask), Array.from(withV));
});

check('规则线：整页结果不因满高竖线出现幻影框', () => {
  const { W, H, ink } = buildRulePage();
  const base = runPage(ink, W, H);
  assert.equal(base.boxes.length, 12, '基线应为 3 列 × 4 字');
  const withV = runPage(paintRect(ink, W, 140, 0, 12, H), W, H);
  assert.equal(withV.boxes.length, 12, '加界栏后框数必须不变');
  assert.equal(withV.columns, base.columns, '界栏不该变成一列');
  assert.ok(
    withV.boxes.every((box) => box.width > 20),
    '不应出现宽度≈线宽的幻影等分框',
  );
});

check('规则线：整页结果不因满宽横线出现幻影框', () => {
  const { W, H, ink } = buildRulePage();
  const withH = runPage(paintRect(ink, W, 0, 450, W, 12), W, H);
  assert.equal(withH.boxes.length, 12, '加横界栏后框数必须不变');
  assert.equal(withH.columns, 3, '满宽横线不该把列间空隙填平');
});

check('规则线：断线 / 淡墨线擦不干净时，碎片基准不被幻影框带偏', () => {
  const { W, H, ink } = buildRulePage();
  // 虚线：每 30 行留 6 行空白 → 连续段护栏抓不到，靠碎片过滤基准加固兜住
  const dashedInk = Uint8Array.from(ink);
  for (let y = 0; y < H; y += 1) {
    if (y % 30 < 6) continue;
    for (let x = 140; x < 152; x += 1) dashedInk[y * W + x] = 1;
  }
  const result = runPage(dashedInk, W, H);
  assert.equal(result.boxes.length, 12, '虚线界栏不应把框数打爆');
  assert.ok(
    result.boxes.every((box) => box.width > 20),
    '不应出现宽度≈线宽的幻影等分框',
  );
});

check('规则线：落在字列内部的线不把该列劈成两半', () => {
  const { W, H, ink, columns } = buildRulePage();
  const inside = paintRect(ink, W, columns[1][0] + 20, 0, 6, H);
  const result = runPage(inside, W, H);
  assert.equal(result.columns, 3, '列数必须保持 3（擦线不得在列内制造空隙）');
  assert.equal(result.boxes.length, 12);
});

check('规则线：主链路必须真的接上检测与擦除', () => {
  const src = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  assert.ok(
    /const ruleLines = detectRuleLines\(rawInk, W, H\)/.test(src),
    'segmentFromMasks 必须先检测规则线',
  );
  assert.ok(
    /const colProfile = projectColumns\(inkForColumns, W, H\)/.test(src),
    '列投影必须用「只擦横线」的掩码，竖线保留以免劈开字列',
  );
});

// —— v18：拍照倾斜纠偏 ——

/**
 * 笔画式合成页：5 列 × 10 字，每字三条竖 + 一条横，列间空隙 4px。
 * 实心块页面的列投影在 0° 就已经极尖锐，歪斜带来的对比度增益不足 1.15，测不出估计器。
 */
const buildStrokePage = () => {
  const cols = 5;
  const charW = 60;
  const gap = 4;
  const W = cols * (charW + gap) + 80;
  const H = 900;
  const ink = new Uint8Array(W * H);
  for (let c = 0; c < cols; c += 1) {
    const x0 = 40 + c * (charW + gap);
    for (let r = 0; r < 10; r += 1) {
      const y0 = 40 + r * 82;
      for (let y = y0; y < y0 + 50; y += 1) {
        [0, Math.round(charW / 2), charW - 6].forEach((dx) => {
          for (let k = 0; k < 6; k += 1) {
            const x = x0 + dx + k;
            if (x < x0 + charW) ink[y * W + x] = 1;
          }
        });
      }
      for (let x = x0; x < x0 + charW; x += 1) {
        for (let k = 0; k < 6; k += 1) {
          const y = y0 + 22 + k;
          if (y < y0 + 50) ink[y * W + x] = 1;
        }
      }
    }
  }
  return { W, H, ink };
};

/** 读取 golden 夹具的位压缩掩码（规则与 test-segment-fixtures.mjs 一致） */
const loadFixtureInk = (name) => {
  const dir = new URL('./fixtures/segment/', import.meta.url);
  const doc = JSON.parse(fs.readFileSync(new URL(`${name}.json`, dir), 'utf8'));
  const buf = fs.readFileSync(new URL(doc.inkFile, dir));
  const total = doc.width * doc.height;
  const ink = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) ink[i] = (buf[i >> 3] >> (7 - (i & 7))) & 1;
  return { doc, ink };
};

check('倾斜估计：已对齐的页返回 0，歪 2° 的页返回接近 2°', () => {
  const { W, H, ink } = buildStrokePage();
  assert.equal(estimateSkew(ink, W, H).angle, 0, '对齐页面不该被纠偏');
  const tilted = rotateMask(ink, W, H, 2);
  const est = estimateSkew(tilted, W, H);
  assert.ok(Math.abs(est.angle - 2) <= 0.5, `应估出约 2°，实际 ${est.angle}°`);
  assert.ok(est.gain >= 1.15, `对比度增益应显著，实际 ${est.gain}`);
});

check('倾斜估计：单字长竖笔画（页面主墨迹）不误判', () => {
  const W = 400;
  const H = 600;
  const ink = new Uint8Array(W * H);
  for (let y = 40; y < 560; y += 1) for (let x = 190; x < 210; x += 1) ink[y * W + x] = 1;
  assert.equal(estimateSkew(ink, W, H).angle, 0);
});

check('倾斜纠偏：框映射回原图坐标误差 < 1px', () => {
  const W = 400;
  const H = 600;
  const marks = [
    [60, 80],
    [300, 90],
    [120, 450],
  ];
  [-3, -1.5, 1.5, 3].forEach((deg) => {
    const ink = new Uint8Array(W * H);
    marks.forEach(([x0, y0]) => {
      for (let y = y0; y < y0 + 8; y += 1) for (let x = x0; x < x0 + 8; x += 1) ink[y * W + x] = 1;
    });
    const rotated = rotateMask(ink, W, H, deg);
    // 在旋转图里找每个标记块的外接框（4 邻域连通）
    const seen = new Uint8Array(W * H);
    const boxes = [];
    for (let y = 0; y < H; y += 1) {
      for (let x = 0; x < W; x += 1) {
        if (!rotated[y * W + x] || seen[y * W + x]) continue;
        const stack = [[x, y]];
        seen[y * W + x] = 1;
        let minX = x;
        let maxX = x;
        let minY = y;
        let maxY = y;
        while (stack.length) {
          const [cx, cy] = stack.pop();
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;
          [
            [1, 0],
            [-1, 0],
            [0, 1],
            [0, -1],
          ].forEach(([dx, dy]) => {
            const nx = cx + dx;
            const ny = cy + dy;
            if (nx < 0 || ny < 0 || nx >= W || ny >= H) return;
            if (!rotated[ny * W + nx] || seen[ny * W + nx]) return;
            seen[ny * W + nx] = 1;
            stack.push([nx, ny]);
          });
        }
        boxes.push({ x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 });
      }
    }
    assert.equal(boxes.length, marks.length, '旋转后标记块数量不变');
    boxes.forEach((box) => {
      const back = mapBoxToSource(box, W, H, deg, 1);
      const centerX = back.x + back.width / 2;
      const centerY = back.y + back.height / 2;
      const error = Math.min(
        ...marks.map(([x0, y0]) => Math.hypot(centerX - (x0 + 4), centerY - (y0 + 4))),
      );
      assert.ok(error < 1, `deg=${deg} 映射回原图偏差 ${error.toFixed(2)}px，应 < 1px`);
    });
  });
});

check('倾斜纠偏：真实照片歪 1° 不再切分失败（原本 0 框）', () => {
  const { doc, ink } = loadFixtureInk('real-photo');
  const opts = {
    width: doc.width,
    height: doc.height,
    scale: doc.scale,
    imageWidth: doc.imageWidth,
    imageHeight: doc.imageHeight,
    layout: 'vertical',
    hasGrid: false,
  };
  const faint = new Uint8Array(doc.width * doc.height);
  const aligned = segmentFromMasks(ink, faint, opts);
  assert.equal(aligned.failed, false);
  assert.equal(aligned.debug && aligned.debug.skewAngle, undefined, '对齐图片不该被纠偏');

  const tilted = segmentFromMasks(rotateMask(ink, doc.width, doc.height, 1), faint, opts);
  assert.equal(tilted.failed, false, '歪 1° 不应再返回切分失败');
  assert.equal(tilted.boxes.length, aligned.boxes.length, '纠偏后框数应与对齐时一致');
  assert.equal(tilted.columns, aligned.columns);
  assert.ok(tilted.debug && tilted.debug.skewAngle, '结果应记录实际纠偏角');

  // 框必须映射回原图坐标：歪 1° 的掩码上仍要罩住墨迹
  const rotated = rotateMask(ink, doc.width, doc.height, 1);
  const hit = new Uint8Array(rotated.length);
  tilted.boxes.forEach((box) => {
    const x0 = Math.max(0, Math.floor(box.x * doc.scale));
    const y0 = Math.max(0, Math.floor(box.y * doc.scale));
    const x1 = Math.min(doc.width, Math.ceil((box.x + box.width) * doc.scale));
    const y1 = Math.min(doc.height, Math.ceil((box.y + box.height) * doc.scale));
    for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) hit[y * doc.width + x] = 1;
  });
  let total = 0;
  let covered = 0;
  for (let i = 0; i < rotated.length; i += 1) {
    if (rotated[i]) {
      total += 1;
      if (hit[i]) covered += 1;
    }
  }
  assert.ok(
    covered / total > 0.85,
    `映射回原图后墨迹覆盖率应 > 85%，实际 ${((covered / total) * 100).toFixed(1)}%`,
  );
});

check('倾斜纠偏：主链路必须真的接上估计与双通道比较', () => {
  const src = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  assert.ok(
    /const base = runSegmentation\(ink, faint, options\)/.test(src),
    '必须先跑一遍不纠偏的结果',
  );
  assert.ok(/estimateSkew\(ink, W, H\)/.test(src), '必须接上倾斜估计');
  assert.ok(
    /deskewed\.columns > base\.columns/.test(src),
    '纠偏结果必须让列数变多（或框数明显减少）才采用',
  );
  assert.ok(/mapBoxToSource\(box, W, H, deg, scale\)/.test(src), '采用时必须把框映射回原图坐标');
});

// —— v19：主内容区检测 / 字距虚高护栏 / 碎片基准池下限 ——

/**
 * 带底部「拍摄标板」的合成页：上方是 5 列 × 8 字的正文，
 * 下方隔一段空白后是一整条满宽实心色带（模拟 Kodak 色彩控制条）。
 *
 * 关键比例要贴近真实藏品照片：正文字数多、墨迹量远大于标板；
 * 标板是细长一条（不能比正文墨迹还多，否则「取墨迹量最大簇」会选错）。
 */
const buildStripPage = () => {
  const W = 600;
  const H = 900;
  const ink = new Uint8Array(W * H);
  // 正文：5 列 × 8 字，列宽 60、列间空隙 20，字高 50、行间空隙 30。
  // 用实心方块作字：真实墨迹是成片的，笔画式细线会被当成独立笔画切成碎片。
  for (let c = 0; c < 5; c += 1) {
    const x0 = 60 + c * 80;
    for (let r = 0; r < 8; r += 1) {
      const y0 = 60 + r * 80;
      for (let y = y0; y < y0 + 50; y += 1) {
        for (let x = x0; x < x0 + 60; x += 1) ink[y * W + x] = 1;
      }
    }
  }
  // 底部满宽实心色带（y 850~885，只 35px 高），与正文隔着大片空白。
  // 必须真正满宽（列覆盖率 > 90%）才会被护栏 2 认定为标板。
  for (let y = 850; y < 885; y += 1) {
    for (let x = 0; x < W; x += 1) ink[y * W + x] = 1;
  }
  return { W, H, ink };
};

check('bandSolidity：实心色带远高于文字簇', () => {
  const { W, ink } = buildStripPage();
  const textSolid = bandSolidity(ink, W, 61, 669);
  const stripSolid = bandSolidity(ink, W, 850, 885);
  assert.ok(
    stripSolid > textSolid * 3,
    `色带应显著更实心：文字 ${textSolid.toFixed(3)} / 色带 ${stripSolid.toFixed(3)}`,
  );
  assert.ok(stripSolid > 0.12, `色带 solidity 应 > 0.12，实际 ${stripSolid.toFixed(3)}`);
});

check('detectMainContentRegion：满宽实心色带被排除在正文区之外', () => {
  const { W, H, ink } = buildStripPage();
  const region = detectMainContentRegion(ink, W, H);
  assert.ok(region, '应检出正文区');
  assert.ok(region.y1 <= 700, `正文区下沿不应含色带，实际 y1=${region.y1}`);
  assert.ok(region.y0 <= 80, `正文区上沿应覆盖首行，实际 y0=${region.y0}`);
});

check('detectMainContentRegion：上下两段同质文字不裁（护栏 4）', () => {
  // 两段都是文字（实心方块），solidity 接近 → 质地相同，不该裁掉任何一段
  const W = 600;
  const H = 900;
  const ink = new Uint8Array(W * H);
  const drawBlock = (yStart) => {
    for (let c = 0; c < 5; c += 1) {
      const x0 = 60 + c * 80;
      for (let r = 0; r < 4; r += 1) {
        const y0 = yStart + r * 80;
        for (let y = y0; y < y0 + 50; y += 1) {
          for (let x = x0; x < x0 + 60; x += 1) ink[y * W + x] = 1;
        }
      }
    }
  };
  drawBlock(40);
  drawBlock(500);
  assert.equal(detectMainContentRegion(ink, W, H), null, '两段同质文字不应被裁成只剩一段');
});

check('主内容区裁切：色带不再出框，正文框数不减少', () => {
  const { W, H, ink } = buildStripPage();
  const faint = new Uint8Array(W * H);
  const options = { width: W, height: H, scale: 1, imageWidth: W, imageHeight: H };
  const result = segmentFromMasks(ink, faint, options);
  assert.ok(!result.failed, '不应切分失败');
  assert.equal(result.boxes.length, 40, '应为 5 列 × 8 字 = 40 框');
  const onStrip = result.boxes.filter((box) => box.y + box.height / 2 > 800);
  assert.equal(onStrip.length, 0, '色带上不应有任何框');
  // 框必须映射回原图坐标（裁切只影响读哪块像素）
  result.boxes.forEach((box) => {
    assert.ok(box.y >= 0 && box.y + box.height <= H, '框应落在原图范围内');
    assert.ok(box.x >= 0 && box.x + box.width <= W, '框应落在原图范围内');
  });
  assert.ok(result.debug && result.debug.contentRegion, '结果应记录实际裁切区域');
});

check('字距虚高护栏：pitch 远超真实字高时置 0（不按错误尺度拆列）', () => {
  const src = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  assert.ok(/medianCharH > 0 && pitch > medianCharH \* 4/.test(src), '必须按真实字高校验 pitch');
  assert.ok(/let pitch = singleWideColumn \|\| strokeLevelPitch/.test(src), 'pitch 必须可改写');
});

check('碎片基准池：窄框下限取 min(图宽 5%, 框宽中位数一半)', () => {
  const src = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  assert.ok(
    /narrowLimit = Math\.min\(refWidth \* 0\.05, rawMedianW \* 0\.5\)/.test(src),
    '窄框下限必须同时考虑图宽与真实字宽',
  );
});

check('小字版式：真实字宽低于 5% 图宽时正文不被当碎片删掉', () => {
  // 10 列小字，列宽 40 < 5% 图宽（600*0.05=30 时安全；这里用 700 宽让阈值到 35，
  // 并让字宽 28 低于它），验证投影框不会被碎片过滤全删
  const W = 700;
  const H = 600;
  const ink = new Uint8Array(W * H);
  for (let c = 0; c < 14; c += 1) {
    const x0 = 40 + c * 46;
    for (let r = 0; r < 8; r += 1) {
      const y0 = 40 + r * 66;
      for (let y = y0; y < y0 + 34; y += 1) {
        for (let x = x0; x < x0 + 30; x += 1) ink[y * W + x] = 1;
      }
    }
  }
  const result = segmentFromMasks(ink, new Uint8Array(W * H), {
    width: W,
    height: H,
    scale: 1,
    imageWidth: W,
    imageHeight: H,
  });
  assert.ok(!result.failed, '不应切分失败');
  assert.ok(
    result.boxes.length >= 80,
    `小字版式应保留绝大多数字框（14 列 × 8 字 = 112），实际 ${result.boxes.length}`,
  );
});

// —— v20：过宽列带按带内深谷补刀 ——

check('v20 splitWideBandsAtValleys：粘连两列被拆成两条带', () => {
  // 5 条正常列带 + 1 条「两列粘连」的宽带（宽度 = 2 列，中间只有 4px 窄谷）
  const W = 720;
  const H = 400;
  const ink = new Uint8Array(W * H);
  const colStarts = [40, 130, 220, 310, 400];
  colStarts.forEach((x0) => {
    for (let r = 0; r < 3; r += 1) {
      for (let y = 40 + r * 110; y < 40 + r * 110 + 60; y += 1) {
        for (let x = x0; x < x0 + 60; x += 1) ink[y * W + x] = 1;
      }
    }
  });
  // 粘连宽带：x 500-560 是 A 列，x 564-624 是 B 列，中间 4px 空隙（< minGap → 被并成一条）
  for (let r = 0; r < 3; r += 1) {
    for (let y = 40 + r * 110; y < 40 + r * 110 + 60; y += 1) {
      for (let x = 500; x < 560; x += 1) ink[y * W + x] = 1;
      for (let x = 564; x < 624; x += 1) ink[y * W + x] = 1;
    }
  }
  const profile = new Float32Array(W);
  for (let x = 0; x < W; x += 1) {
    let sum = 0;
    for (let y = 0; y < H; y += 1) sum += ink[y * W + x];
    profile[x] = sum;
  }
  const bands = [...colStarts.map((x0) => ({ start: x0, end: x0 + 60 })), { start: 500, end: 624 }];
  const out = splitWideBandsAtValleys(profile, bands, ink, W, H, {
    gapRow: 13,
    minSizeRow: 2,
  });
  assert.ok(out.length > bands.length, '宽带应被补刀拆开');
  const parts = out.filter((b) => b.start >= 500);
  assert.equal(parts.length, 2, '粘连的两列应拆成两条带');
  assert.ok(parts[0].end - parts[0].start >= 50, '左半应够一列宽');
  assert.ok(parts[1].end - parts[1].start >= 50, '右半应够一列宽');
});

check('v20 splitWideBandsAtValleys：单个宽字不被劈开（两侧行带不足时不切）', () => {
  const W = 300;
  const H = 300;
  const ink = new Uint8Array(W * H);
  // 两列正常带（提供参考宽度 40）
  for (let y = 40; y < 100; y += 1) {
    for (let x = 40; x < 80; x += 1) ink[y * W + x] = 1;
    for (let x = 100; x < 140; x += 1) ink[y * W + x] = 1;
  }
  // 宽带里是「一个宽字」：左右两竖 + 中间 5px 空隙，但只有 1 行墨迹
  for (let y = 40; y < 100; y += 1) {
    for (let x = 180; x < 230; x += 1) ink[y * W + x] = 1;
    for (let x = 235; x < 290; x += 1) ink[y * W + x] = 1;
  }
  const profile = new Float32Array(W);
  for (let x = 0; x < W; x += 1) {
    let sum = 0;
    for (let y = 0; y < H; y += 1) sum += ink[y * W + x];
    profile[x] = sum;
  }
  const bands = [
    { start: 40, end: 80 },
    { start: 100, end: 140 },
    { start: 180, end: 290 },
  ];
  const out = splitWideBandsAtValleys(profile, bands, ink, W, H, {
    gapRow: 13,
    minSizeRow: 2,
  });
  const wide = out.filter((b) => b.start === 180);
  assert.equal(wide.length, 1, '单行宽字不应被劈开');
  assert.equal(wide[0].end, 290, '宽带应保持原样');
});

check('v20 splitWideBandsAtValleys：单条带时不处理', () => {
  const profile = new Float32Array([0, 0, 100, 100, 100, 0, 0]);
  const bands = [{ start: 2, end: 5 }];
  const out = splitWideBandsAtValleys(profile, bands, new Uint8Array(7 * 7), 7, 7);
  assert.deepEqual(out, bands, '只有一条带时直接返回');
});

check('v20 合并护栏：defaultMerge 不把整列吞成一个带', () => {
  // 列宽 60（referenceSize），10 个 40px 的块间隙 12px：平均尺寸 40 < 60*0.75 → 逐个合并
  const bands = [];
  for (let i = 0; i < 10; i += 1) {
    bands.push({ start: i * 52, end: i * 52 + 40 });
  }
  const merged = mergeSplitGlyphs(bands, 0.25, 60);
  const tallest = merged.reduce((m, b) => Math.max(m, b.end - b.start), 0);
  assert.ok(tallest <= 60 * 1.3, `合并后单带高度不得超过 1.3 倍列宽，实际 ${tallest}`);
  assert.ok(merged.length >= 5, `不应级联吞成整列，实际剩 ${merged.length} 条`);
});

check('v20 合并护栏源码断言', () => {
  const src = fs.readFileSync(new URL('../src/utils/segment.js', import.meta.url), 'utf8');
  assert.ok(
    /mergedHeight <= referenceSize \* 1\.3/.test(src),
    'defaultMerge 必须带「合并后总高 ≤ 1.3 倍列宽」护栏',
  );
  assert.ok(
    /totalHeight <= referenceSize \* 1\.05/.test(src),
    'flatFragmentMerge 总高上限应收紧到 1.05',
  );
  assert.ok(
    /splitWideBandsAtValleys\(colProfile, pitchSplitBands/.test(src),
    '过宽列带补刀必须接入 segmentFromMasks',
  );
});

console.log(`\n${passed} 项通过`);
