/**
 * segmentCharacters 的实现（原 segment.js 主入口）：主线程只做解码 + buildInkMask，
 * 投影/分带计算和格线掩码（faint）都交给 Worker；Worker 不可用或失败时回退同步计算。
 * 组件从这里 import { segmentCharacters }。
 */
import {
  loadImageElement,
  buildInkMask,
  buildFaintMask,
  segmentFromMasks,
  releaseImageElement,
} from './segment.js';

export const segmentCharacters = async (imageSrc, options = {}) => {
  // preloadedImage：调用方已经解码好的位图（取尺寸时顺带复用），所有权仍归调用方
  const img = options.preloadedImage || (await loadImageElement(imageSrc));
  const ownsImage = !options.preloadedImage;
  try {
    // faint 只有有格字帖的格线检测用得上，而且是最贵的一段（1600px 图 0.4~1.2s），
    // 所以主线程一律不算，交给 Worker 用同一份 buildFaintMask 计算。
    // inkStyle：人工确认的底色（auto/light/dark），黑底帖外圈白纸时手动指定可救；
    // ignoreRed：过滤朱红印章，红色像素不进墨迹掩码；
    // inkColor/paperColor：人工选色器指定的字色/纸色（[r,g,b]），按颜色距离二分类
    const mask = buildInkMask(img, options.maxSize, {
      withFaint: false,
      inkStyle: options.inkStyle || 'auto',
      ignoreRed: Boolean(options.ignoreRed),
      inkColor: Array.isArray(options.inkColor) ? options.inkColor : null,
      paperColor: Array.isArray(options.paperColor) ? options.paperColor : null,
    });
    // 把候选线需要的掩码交给调用方复用，避免编辑器再解码一次原图。
    // 只传 ink：faint 只有自动切分用得上，常驻会白占一份 1600px 级缓冲。
    if (typeof options.onMask === 'function') {
      options.onMask({
        width: mask.width,
        height: mask.height,
        scale: mask.scale,
        ink: mask.ink,
      });
    }
    const maskOptions = {
      width: mask.width,
      height: mask.height,
      scale: mask.scale,
      // 必须直接取 img 的真实尺寸 —— 用 width/scale 反推会有 1~2px 舍入误差，
      // 导致与 naturalWidth 严格相等判断失败、缓存永不命中。
      imageWidth: img.naturalWidth || img.width,
      imageHeight: img.naturalHeight || img.height,
      layout: options.layout,
      hasGrid: options.hasGrid,
      inkStyle: options.inkStyle,
    };
    // 有格字帖才需要 faint：把算它需要的输入（gray/region/印章掩码）一起送进 Worker
    const faintInput = options.hasGrid
      ? {
          gray: mask.gray,
          redMask: mask.redMask,
          threshold: mask.threshold,
          region: mask.region,
        }
      : null;
    // 切分计算挪进 Worker，避免 1600px 图卡主线程 1s+；
    // Worker 不可用（老 WebView/测试环境）或请求失败时回退同步计算
    if (options.worker !== false) {
      try {
        return await segmentInWorker(mask.ink, null, maskOptions, faintInput);
      } catch {
        // 落到下面的同步路径
      }
    }
    const faint = faintInput
      ? buildFaintMask(
          faintInput.gray,
          mask.ink,
          mask.width,
          mask.height,
          faintInput.threshold,
          faintInput.region,
          faintInput.redMask,
        )
      : null;
    return segmentFromMasks(mask.ink, faint, maskOptions);
  } finally {
    // 只释放自己解码的位图；调用方传进来的由它自己释放
    if (ownsImage) releaseImageElement(img);
  }
};

/**
 * segmentFromMasks 的 Web Worker 客户端。
 *
 * - 懒创建：第一次调用才 new Worker（module worker，Vite 会打包成独立 chunk）。
 * - 每个请求带自增 id 关联响应；Worker 内抛错以 { id, error } 返回。
 * - 请求带超时：Worker 静默死掉（不触发 onerror）时 reject，调用方回退同步计算，
 *   避免 Promise 永不 settle、UI 永久停在 loading。
 * - 调用方（segmentCharacters）在 Worker 不可用或请求失败时回退到主线程同步计算，
 *   功能不受影响，只是退回旧行为。
 */

let worker = null;
let nextId = 1;
const pending = new Map();
const WORKER_TIMEOUT_MS = 20000;

const ensureWorker = () => {
  if (worker) return worker;
  if (typeof Worker === 'undefined') return null;
  const instance = new Worker(new URL('../workers/segmentWorker.js', import.meta.url), {
    type: 'module',
  });
  instance.onmessage = (event) => {
    const { id, result, error } = event.data || {};
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (error) entry.reject(new Error(error));
    else entry.resolve(result);
  };
  instance.onerror = (event) => {
    // Worker 级故障（脚本加载失败等）：拒绝所有在途请求并丢弃实例，
    // 下次调用会尝试重建
    for (const entry of pending.values())
      entry.reject(new Error(event.message || 'segment worker failed'));
    pending.clear();
    instance.terminate();
    if (worker === instance) worker = null;
  };
  worker = instance;
  return worker;
};

/**
 * 在 Worker 里跑一次切分。掩码以 ArrayBuffer 传输：
 * - ink 由调用方克隆一份 buffer 传入（主线程还要保留 onMask 复用的那份）
 * - faint 主线程不再使用，直接 transfer 零拷贝
 * - extra（有格字帖）：gray / redMask 也 transfer 给 Worker 算 faint，
 *   主线程不再为 faint 冻 0.4~1.2s
 * @param {Uint8Array} ink
 * @param {Uint8Array|null} faint
 * @param {object} options 传给 segmentFromMasks 的参数
 * @param {{gray:Uint8Array, redMask:Uint8Array|null, threshold:number, region:object}|null} [extra]
 * @returns {Promise<import('./segment.js').SegmentResult>} 失败抛错，由调用方回退
 */
export const segmentInWorker = async (ink, faint, options, extra = null) => {
  const instance = ensureWorker();
  if (!instance) throw new Error('Worker unavailable');
  const id = nextId;
  nextId += 1;
  const task = new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
  });
  const transfer = [];
  // ink / gray / redMask 都用「复制一份」而不是 transfer：Worker 失败时调用方还要
  // 回退主线程同步计算，transfer 会把原 buffer detach 掉，回退路径拿到空掩码。
  // 复制一份 1600px 级掩码约 0.5ms，相对 faint 的 1s 可忽略。
  const inkBuffer =
    typeof SharedArrayBuffer !== 'undefined' && ink.buffer instanceof SharedArrayBuffer
      ? ink.buffer
      : ink.slice().buffer;
  let faintBuffer = null;
  if (faint) {
    faintBuffer = faint.buffer;
    transfer.push(faintBuffer);
  }
  let grayBuffer = null;
  let redMaskBuffer = null;
  if (extra) {
    grayBuffer = extra.gray.slice().buffer;
    if (extra.redMask) redMaskBuffer = extra.redMask.slice().buffer;
  }
  instance.postMessage(
    {
      id,
      ink: inkBuffer,
      faint: faintBuffer,
      gray: grayBuffer,
      redMask: redMaskBuffer,
      threshold: extra ? extra.threshold : undefined,
      region: extra ? extra.region : null,
      ...options,
    },
    transfer,
  );
  // 超时兜底：Worker 静默死掉时不至于永久 loading
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.delete(id)) reject(new Error('segment worker timeout'));
    }, WORKER_TIMEOUT_MS);
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
};
