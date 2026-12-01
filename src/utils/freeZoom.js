/**
 * 整幅图片自由缩放的纯几何计算
 *
 * 只做数学，不碰 DOM，方便在 node 里直接单测。
 * 坐标系约定：
 *  - viewport 是查看器的可视区尺寸 { width, height }
 *  - content 是图片在「整幅」状态下实际占的布局尺寸（由 CSS 的 max-width/max-height
 *    让浏览器算出来，再用 offsetWidth/offsetHeight 读回，不再自己算 contain）
 *  - view = { scale, x, y }，scale 相对整幅尺寸（1 = 整幅刚好放进可视区），
 *    x/y 是相对可视区中心的偏移（像素，右/下为正）
 *
 * 之所以用「相对中心的偏移」而不是「左上角坐标」：缩放锚点计算、居中复位
 * 都只需要加减，边界限制也退化成对称区间，代码和测试都更短。
 */

export const MIN_SCALE = 1;
export const MAX_SCALE = 8;
/** 单击放大/缩小按钮的倍率 */
export const ZOOM_STEP = 1.25;
/** 双击在「整幅」与「放大看细节」之间切换的目标倍率 */
export const DOUBLE_TAP_SCALE = 2.5;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
/** 把 -0 归一成 0：Math.min(0, -0) 会得到 -0，写进 style 虽无害但会让测试与序列化结果别扭 */
const normalizeZero = (value) => (value === 0 ? 0 : value);

/** 把倍率夹到合法区间；非法输入回落到最小值而不是 NaN */
export const clampScale = (scale, min = MIN_SCALE, max = MAX_SCALE) => {
  const value = Number(scale);
  if (!Number.isFinite(value) || value <= 0) return min;
  return clamp(value, min, max);
};

/** 单个方向的平移上限：图片比可视区大多少，就能平移多少（对称，故取一半） */
export const panLimit = (scale, viewportSize, contentSize) => {
  const scaled = (Number(contentSize) || 0) * (Number(scale) || 0);
  const visible = Number(viewportSize) || 0;
  return Math.max(0, (scaled - visible) / 2);
};

/**
 * 把视图夹回合法范围。
 * 关键点：某一方向图片没超出可视区时，该方向偏移必须是 0（保持居中），
 * 否则会出现「图片比屏幕小却能被拖到边角」的怪异手感。
 */
export const clampPan = (view, viewport, content) => {
  const scale = clampScale(view && view.scale);
  const limitX = panLimit(scale, viewport && viewport.width, content && content.width);
  const limitY = panLimit(scale, viewport && viewport.height, content && content.height);
  const x = Number(view && view.x);
  const y = Number(view && view.y);
  return {
    scale,
    x: normalizeZero(clamp(Number.isFinite(x) ? x : 0, -limitX, limitX)),
    y: normalizeZero(clamp(Number.isFinite(y) ? y : 0, -limitY, limitY)),
  };
};

/** 整幅复位 */
export const resetView = () => ({ scale: MIN_SCALE, x: 0, y: 0 });

/** 平移一段像素（会被夹回边界） */
export const panBy = (view, dx, dy, viewport, content) =>
  clampPan(
    {
      scale: view && view.scale,
      x: (Number(view && view.x) || 0) + (Number(dx) || 0),
      y: (Number(view && view.y) || 0) + (Number(dy) || 0),
    },
    viewport,
    content,
  );

/**
 * 以某个锚点为中心缩放到 nextScale。
 * anchor 是相对可视区中心的坐标（右/下为正）；不传则按中心缩放。
 * 锚点下的那块画面在缩放前后保持不动，这是「捏合放大不跑偏」的关键。
 */
export const zoomAt = (view, nextScale, anchor, viewport, content) => {
  const scale = clampScale(view && view.scale);
  const target = clampScale(nextScale);
  const anchorX = Number(anchor && anchor.x) || 0;
  const anchorY = Number(anchor && anchor.y) || 0;
  // 锚点在图片内容坐标里的位置（缩放前）
  const contentX = (anchorX - (Number(view && view.x) || 0)) / scale;
  const contentY = (anchorY - (Number(view && view.y) || 0)) / scale;
  return clampPan(
    { scale: target, x: anchorX - contentX * target, y: anchorY - contentY * target },
    viewport,
    content,
  );
};

/**
 * 双指捏合：同时处理「缩放」和「中点移动带来的平移」。
 * start 记录起始 view 与起始两指中点/距离，current 是当前中点与距离。
 */
export const pinchView = (start, current, viewport, content) => {
  const base = start && start.view ? start.view : resetView();
  const startDistance = Number(start && start.distance) || 0;
  const distance = Number(current && current.distance) || 0;
  const ratio = startDistance > 0 && distance > 0 ? distance / startDistance : 1;
  const targetScale = clampScale((Number(base.scale) || MIN_SCALE) * ratio);

  const startX = Number(start && start.x) || 0;
  const startY = Number(start && start.y) || 0;
  const currentX = Number(current && current.x) || 0;
  const currentY = Number(current && current.y) || 0;

  // 起始中点下对应的内容坐标
  const contentX = (startX - (Number(base.x) || 0)) / (Number(base.scale) || MIN_SCALE);
  const contentY = (startY - (Number(base.y) || 0)) / (Number(base.scale) || MIN_SCALE);

  return clampPan(
    {
      scale: targetScale,
      x: currentX - contentX * targetScale,
      y: currentY - contentY * targetScale,
    },
    viewport,
    content,
  );
};

/** 双击切换：已经放大过就复位，否则放大到 DOUBLE_TAP_SCALE */
export const toggleView = (view, anchor, viewport, content) => {
  const scale = Number(view && view.scale) || MIN_SCALE;
  if (scale > MIN_SCALE * 1.05) return resetView();
  return zoomAt(view, DOUBLE_TAP_SCALE, anchor, viewport, content);
};

/** 视图是否处于「放大」状态（用于按钮禁用态与提示文案） */
export const isZoomed = (view) => (Number(view && view.scale) || MIN_SCALE) > MIN_SCALE * 1.05;
