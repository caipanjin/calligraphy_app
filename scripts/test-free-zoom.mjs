/**
 * 自由缩放几何计算的测试
 *
 * 这些函数决定了「捏合放大跑不跑偏、拖到边界会不会飞出去」，
 * 出错的症状很隐蔽（只是手感怪），所以逐条钉死。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const mod = await import(pathToFileURL(path.join(root, 'src/utils/freeZoom.js')).href);
const {
  MIN_SCALE,
  MAX_SCALE,
  ZOOM_STEP,
  DOUBLE_TAP_SCALE,
  clampScale,
  panLimit,
  clampPan,
  resetView,
  panBy,
  zoomAt,
  pinchView,
  toggleView,
  isZoomed,
} = mod;

let checks = 0;
const check = (name, fn) => {
  fn();
  checks += 1;
  console.log(`PASS  ${name}`);
};

// 竖幅图片放进竖向可视区：由 CSS 的 contain 约束成刚好贴满（400×600）。
// 注意 content 现在是「浏览器算出来的布局尺寸」，不是本模块算的，
// 所以这里直接给结果值，不再测 fitContent。
const viewport = { width: 400, height: 600 };
const content = { width: 400, height: 600 };

check('clampScale 夹在 [1, 8]，非法值回落到 1', () => {
  assert.equal(MIN_SCALE, 1);
  assert.equal(MAX_SCALE, 8);
  assert.equal(clampScale(0.3), 1);
  assert.equal(clampScale(100), 8);
  assert.equal(clampScale(NaN), 1);
  assert.equal(clampScale(undefined), 1);
  assert.equal(clampScale(2.5), 2.5);
});

check('panLimit：没超出可视区时上限为 0', () => {
  assert.equal(panLimit(1, 400, 400), 0);
  assert.equal(panLimit(2, 400, 400), 200);
  assert.equal(panLimit(1, 400, 200), 0);
  assert.equal(panLimit(2, 600, 300), 0);
});

check('clampPan：整幅时任何偏移都被清零（图片始终居中）', () => {
  assert.deepEqual(clampPan({ scale: 1, x: 120, y: -80 }, viewport, content), {
    scale: 1,
    x: 0,
    y: 0,
  });
});

check('clampPan：放大后偏移被限制在边界内', () => {
  // scale=2 → 内容 800x1200，可视 400x600 → 各方向可动 200/300
  assert.deepEqual(clampPan({ scale: 2, x: 999, y: -999 }, viewport, content), {
    scale: 2,
    x: 200,
    y: -300,
  });
  assert.deepEqual(clampPan({ scale: 2, x: -50, y: 60 }, viewport, content), {
    scale: 2,
    x: -50,
    y: 60,
  });
});

check('clampPan：非法输入不产生 NaN', () => {
  const result = clampPan({ scale: 2, x: NaN, y: undefined }, viewport, content);
  assert.equal(result.x, 0);
  assert.equal(result.y, 0);
  assert.equal(result.scale, 2);
});

check('resetView 回到整幅居中', () => {
  assert.deepEqual(resetView(), { scale: 1, x: 0, y: 0 });
});

check('panBy 累加并夹回边界', () => {
  assert.deepEqual(panBy({ scale: 2, x: 0, y: 0 }, 100, 50, viewport, content), {
    scale: 2,
    x: 100,
    y: 50,
  });
  assert.deepEqual(panBy({ scale: 2, x: 0, y: 0 }, 9999, 0, viewport, content), {
    scale: 2,
    x: 200,
    y: 0,
  });
});

check('zoomAt：以中心放大时偏移保持对称', () => {
  const next = zoomAt({ scale: 1, x: 0, y: 0 }, 2, { x: 0, y: 0 }, viewport, content);
  assert.deepEqual(next, { scale: 2, x: 0, y: 0 });
});

check('zoomAt：锚点下的内容缩放前后不动', () => {
  const before = { scale: 1, x: 0, y: 0 };
  const anchor = { x: 100, y: 150 };
  const after = zoomAt(before, 2, anchor, viewport, content);
  // 反解锚点对应的内容坐标，缩放前后应一致
  const contentBefore = {
    x: (anchor.x - before.x) / before.scale,
    y: (anchor.y - before.y) / before.scale,
  };
  const contentAfter = {
    x: (anchor.x - after.x) / after.scale,
    y: (anchor.y - after.y) / after.scale,
  };
  assert.ok(Math.abs(contentBefore.x - contentAfter.x) < 1e-9, 'x 锚点漂移');
  assert.ok(Math.abs(contentBefore.y - contentAfter.y) < 1e-9, 'y 锚点漂移');
});

check('zoomAt：放大超过上限被夹住，缩到 1 时归位居中', () => {
  assert.equal(zoomAt({ scale: 1, x: 0, y: 0 }, 99, { x: 0, y: 0 }, viewport, content).scale, 8);
  assert.deepEqual(zoomAt({ scale: 2, x: 50, y: 60 }, 0.2, { x: 0, y: 0 }, viewport, content), {
    scale: 1,
    x: 0,
    y: 0,
  });
});

check('ZOOM_STEP 连乘能覆盖 1→8 区间', () => {
  let scale = 1;
  let steps = 0;
  while (scale < MAX_SCALE && steps < 100) {
    scale = clampScale(scale * ZOOM_STEP);
    steps += 1;
  }
  assert.equal(scale, MAX_SCALE);
  assert.ok(steps <= 10, `放大到上限用了 ${steps} 步，太多`);
});

check('pinchView：距离翻倍则倍率翻倍', () => {
  const start = { view: resetView(), distance: 100, x: 0, y: 0 };
  const next = pinchView(start, { distance: 200, x: 0, y: 0 }, viewport, content);
  assert.equal(next.scale, 2);
});

check('pinchView：中点移动会带动平移', () => {
  const start = { view: { scale: 2, x: 0, y: 0 }, distance: 100, x: 0, y: 0 };
  const next = pinchView(start, { distance: 100, x: 40, y: -30 }, viewport, content);
  assert.deepEqual(next, { scale: 2, x: 40, y: -30 });
});

check('pinchView：非法距离不产生 NaN', () => {
  const start = { view: resetView(), distance: 0, x: 0, y: 0 };
  const next = pinchView(start, { distance: 0, x: 0, y: 0 }, viewport, content);
  assert.equal(next.scale, 1);
  assert.equal(next.x, 0);
  assert.equal(next.y, 0);
});

check('toggleView：整幅时放大，已放大则复位', () => {
  const zoomed = toggleView(resetView(), { x: 0, y: 0 }, viewport, content);
  assert.equal(zoomed.scale, DOUBLE_TAP_SCALE);
  assert.deepEqual(toggleView(zoomed, { x: 0, y: 0 }, viewport, content), resetView());
  // 1.02 倍这种「几乎没放大」的残留也当作整幅处理
  assert.equal(
    toggleView({ scale: 1.02, x: 0, y: 0 }, { x: 0, y: 0 }, viewport, content).scale,
    DOUBLE_TAP_SCALE,
  );
});

check('isZoomed 判定阈值', () => {
  assert.equal(isZoomed(resetView()), false);
  assert.equal(isZoomed({ scale: 1.02 }), false);
  assert.equal(isZoomed({ scale: 2 }), true);
  assert.equal(isZoomed(null), false);
});

check('缩放后内容尺寸与平移上限自洽（不会拖出空白）', () => {
  for (const scale of [1, 1.5, 2, 3.3, 8]) {
    const limitX = panLimit(scale, viewport.width, content.width);
    const limitY = panLimit(scale, viewport.height, content.height);
    const max = clampPan({ scale, x: 1e6, y: 1e6 }, viewport, content);
    assert.equal(max.x, limitX);
    assert.equal(max.y, limitY);
    // 平移上限不能超过内容超出可视区的一半（否则会露出底色）
    assert.ok(limitX <= Math.max(0, (content.width * scale - viewport.width) / 2) + 1e-9);
    assert.ok(limitY <= Math.max(0, (content.height * scale - viewport.height) / 2) + 1e-9);
  }
});

console.log(`\n${checks} passed`);
