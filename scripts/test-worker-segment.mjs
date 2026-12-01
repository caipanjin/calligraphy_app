/**
 * Worker 路径冒烟（真实浏览器）：验证
 *   1) segmentInWorker 直接传 faint 与主线程 segmentFromMasks 结果一致；
 *   2) 只传 gray 时，Worker 内部 buildFaintMask 算出的 faint 与主线程一致
 *      （v15 把 faint 从主线程搬进 Worker 的回归保护）。
 * 掩码取 scripts/fixtures/segment 的 golden 夹具（真实字帖形态）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { newPage } from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIR = path.join(HERE, 'fixtures', 'segment');
const APP_URL = process.env.APP_URL || 'http://localhost:5173/';

const unpack = (buf, length) => {
  const out = new Uint8ClampedArray(length);
  for (let i = 0; i < length; i += 1) out[i] = (buf[i >> 3] >> (7 - (i & 7))) & 1;
  return out;
};

const CASES = ['couplet-vertical.json', 'shi-vertical.json', 'real-photo.json'];
let failed = 0;
for (const name of CASES) {
  const doc = JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
  const pixelCount = doc.width * doc.height;
  const ink = unpack(fs.readFileSync(path.join(DIR, doc.inkFile)), pixelCount);
  const faint = unpack(fs.readFileSync(path.join(DIR, doc.faintFile)), pixelCount);
  const payload = {
    width: doc.width,
    height: doc.height,
    scale: doc.scale,
    ink64: Buffer.from(ink.buffer).toString('base64'),
    faint64: Buffer.from(faint.buffer).toString('base64'),
  };

  const page = await newPage(APP_URL);
  const result = await page.evaluate(async (data) => {
    const b64ToU8 = (b64) => Uint8ClampedArray.from(atob(b64), (ch) => ch.charCodeAt(0));
    const { segmentFromMasks, buildFaintMask } = await import('/src/utils/segment.js');
    const { segmentInWorker } = await import('/src/utils/segmentWorkerClient.js');
    const ink = b64ToU8(data.ink64);
    const faint = b64ToU8(data.faint64);
    const opts = {
      width: data.width,
      height: data.height,
      scale: data.scale,
      layout: 'auto',
      hasGrid: true,
    };
    // 造一份 gray：纸 245、墨 40，另加一条竖细线（格线）让 faint 非空
    const gray = new Uint8Array(data.width * data.height).fill(245);
    for (let p = 0; p < gray.length; p += 1) if (ink[p]) gray[p] = 40;
    for (let y = 0; y < data.height; y += 1) gray[y * data.width + 10] = 220;
    const region = { x0: 0, y0: 0, x1: data.width, y1: data.height };
    const threshold = 128;
    const localFaint = buildFaintMask(gray, ink, data.width, data.height, threshold, region, null);

    const round = (r) => ({
      layout: r.layout,
      failed: Boolean(r.failed),
      boxes: r.boxes.map((b) => [
        Math.round(b.x),
        Math.round(b.y),
        Math.round(b.width),
        Math.round(b.height),
      ]),
    });

    const syncWithFaint = round(segmentFromMasks(ink, faint, opts));
    const workerWithFaint = round(await segmentInWorker(ink, faint, opts));
    const syncGray = round(segmentFromMasks(ink, localFaint, opts));
    // 只传 gray：Worker 内部算 faint
    const workerGray = round(
      await segmentInWorker(ink, null, opts, { gray, redMask: null, threshold, region }),
    );
    return { syncWithFaint, workerWithFaint, syncGray, workerGray };
  }, payload);
  await page.close();

  const sameFaint = JSON.stringify(result.syncWithFaint) === JSON.stringify(result.workerWithFaint);
  const sameGray = JSON.stringify(result.syncGray) === JSON.stringify(result.workerGray);
  console.log(
    `${sameFaint && sameGray ? 'PASS' : 'FAIL'}  ${name}  faint=${result.workerWithFaint.boxes.length} 框  gray=${result.workerGray.boxes.length} 框`,
  );
  if (!sameFaint || !sameGray) {
    failed += 1;
    console.log(JSON.stringify(result, null, 2).slice(0, 1200));
  }
}
if (failed > 0) throw new Error(`${failed} 个夹具 Worker/同步结果不一致`);
console.log('OK Worker（含 gray 内部算 faint）与主线程结果一致');

// 回退路径：Worker 构造失败时必须回退主线程同步计算。
// 这条守住「gray 被 transfer 掉后回退路径拿到空掩码」的坑。
const page = await newPage(APP_URL);
const fallback = await page.evaluate(async () => {
  const W = 300;
  const H = 220;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#f6f3ea';
  ctx.fillRect(0, 0, W, H);
  // 浅灰格线（faint 的来源）
  ctx.strokeStyle = '#d8d0c0';
  ctx.lineWidth = 2;
  for (let x = 40; x < W; x += 80) {
    ctx.beginPath();
    ctx.moveTo(x, 20);
    ctx.lineTo(x, H - 20);
    ctx.stroke();
  }
  // 黑字
  ctx.fillStyle = '#222';
  for (let r = 0; r < 2; r += 1) {
    for (let c = 0; c < 2; c += 1) {
      const x = 50 + c * 80;
      const y = 50 + r * 90;
      ctx.fillRect(x, y, 50, 8);
      ctx.fillRect(x, y + 34, 50, 8);
      ctx.fillRect(x + 21, y, 8, 60);
    }
  }
  const url = canvas.toDataURL('image/png');
  const RealWorker = window.Worker;
  window.Worker = class {
    constructor() {
      throw new Error('worker disabled for test');
    }
  };
  try {
    const client = await import('/src/utils/segmentWorkerClient.js?fallback=1');
    const result = await client.segmentCharacters(url, { hasGrid: true });
    return { failed: Boolean(result.failed), boxes: (result.boxes || []).length };
  } finally {
    window.Worker = RealWorker;
  }
});
await page.close();
const fallbackOk = !fallback.failed && fallback.boxes > 0;
console.log(`${fallbackOk ? 'PASS' : 'FAIL'}  回退路径（Worker 不可用）  ${fallback.boxes} 框`);
if (!fallbackOk) throw new Error('Worker 不可用时回退主线程失败');
console.log('OK Worker 不可用时能回退主线程并算出字框');
