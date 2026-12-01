/**
 * 切分计算 Worker：只跑 buildFaintMask + segmentFromMasks（同步纯函数，不依赖 DOM）。
 *
 * 主线程负责图像解码与 buildInkMask（需要 canvas），把掩码和算 faint 需要的
 * gray/region 传过来后，这边做格线掩码 + 投影 / 分带 / 字框计算——两段加起来
 * 在 1600px 图上要 1s+，挪进 Worker 后主线程不再被卡死。
 *
 * 协议：{ id, ink: ArrayBuffer, faint: ArrayBuffer|null, gray: ArrayBuffer|null,
 * redMask: ArrayBuffer|null, threshold, region, width, height, scale,
 * imageWidth, imageHeight, layout, hasGrid } → { id, result } 或 { id, error }。
 * 掩码按 ArrayBuffer 传入，这边重建 TypedArray 视图。
 */
import { buildFaintMask, segmentFromMasks } from '../utils/segment';

self.onmessage = (event) => {
  const { id, ink, faint, gray, redMask, threshold, region, ...options } = event.data;
  try {
    const inkMask = new Uint8Array(ink);
    let faintMask = faint ? new Uint8Array(faint) : null;
    // 主线程把 gray 交过来：faint 在 Worker 里算，与主线程逐像素一致
    if (!faintMask && gray) {
      faintMask = buildFaintMask(
        new Uint8Array(gray),
        inkMask,
        options.width,
        options.height,
        threshold,
        region,
        redMask ? new Uint8Array(redMask) : null,
      );
    }
    const result = segmentFromMasks(inkMask, faintMask, options);
    // result 只含 plain object / number / string / undefined，可直接结构化克隆
    self.postMessage({ id, result });
  } catch (error) {
    self.postMessage({ id, error: error && error.message ? error.message : String(error) });
  }
};
