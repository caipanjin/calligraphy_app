/**
 * downscale.js 的单元测试（用最小 DOM 桩，不联网、不需要浏览器）
 *
 * 重点验证：超大图按长边 2400 等比缩放、JPEG 0.9 编码、
 * bitmap 用完即 close，以及任何异常都原样返回（降采样是优化，失败不能丢图）。
 */
import assert from 'node:assert/strict';

let checks = 0;
const check = async (name, fn) => {
  await fn();
  checks += 1;
  console.log(`PASS  ${name}`);
};

const calls = [];
let bitmapClosed = false;

globalThis.Image = class {
  constructor() {
    this.naturalWidth = 5000;
    this.naturalHeight = 4000;
  }
  set src(value) {
    this._src = value;
    queueMicrotask(() => this.onload && this.onload());
  }
  get src() {
    return this._src;
  }
};
globalThis.createImageBitmap = async () => ({
  close() {
    bitmapClosed = true;
  },
});
globalThis.fetch = async () => ({ blob: async () => ({}) });
globalThis.document = {
  createElement: () => ({
    width: 0,
    height: 0,
    getContext: () => ({
      fillStyle: '',
      fillRect: () => {},
      drawImage: (...args) => calls.push(args.slice(1)),
    }),
    toDataURL: (type, quality) => {
      calls.push([type, quality]);
      return `data:image/jpeg;base64,${'A'.repeat(1000)}`;
    },
  }),
};

const { downscaleImage, MAX_SIDE } = await import('../src/utils/downscale.js');

await check('MAX_SIDE 是 2400', () => {
  assert.equal(MAX_SIDE, 2400);
});

await check('超大图等比缩放到长边 2400，并以 JPEG 0.9 编码', async () => {
  const out = await downscaleImage(`data:image/jpeg;base64,${'A'.repeat(500)}`);
  assert.ok(out.startsWith('data:image/jpeg'));
  // 5000×4000 → 长边 2400，即 2400×1920
  assert.deepEqual(
    calls.find((c) => c.length === 4),
    [0, 0, 2400, 1920],
  );
  assert.ok(calls.some((c) => c[0] === 'image/jpeg' && c[1] === 0.9));
});

await check('bitmap 用完必须 close，否则位图滞留在内存里', () => {
  assert.ok(bitmapClosed);
});

await check('非法输入原样返回，不抛错', async () => {
  assert.equal(await downscaleImage(''), '');
  assert.equal(await downscaleImage(null), null);
  assert.equal(await downscaleImage(undefined), undefined);
  assert.equal(await downscaleImage(123), 123);
});

console.log(`\n${checks} passed`);
