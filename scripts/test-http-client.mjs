/**
 * httpClient 网络层错误分类的测试
 *
 * 用假 fetch 验证 fetchText / fetchImageAsDataUrl 的 Web 路径：
 *  - 超时 → FetchError TIMEOUT（fetch 桩监听 abort 后才 reject）
 *  - 断网（TypeError + navigator.onLine=false）→ OFFLINE
 *  - 连接失败（TypeError，在线）→ NETWORK
 *  - 403/451 → BLOCKED（防盗链），其他非 2xx → HTTP
 *  - 外部 AbortSignal → CANCEL，且不覆盖更具体的分类
 *  - 成功路径照常返回；describeFetchError 文案映射
 */
import assert from 'node:assert/strict';

/* ---------- 可编程的 fetch 桩 ---------- */
let fetchImpl = async () => ({
  status: 200,
  text: async () => 'ok',
  blob: async () => ({ type: 'image/png' }),
});
globalThis.fetch = (url, options) => fetchImpl(url, options);

// FileReader：fetchImageAsDataUrl 用它把 blob 转 dataURL
globalThis.FileReader = class {
  readAsDataURL() {
    setTimeout(() => {
      this.result = 'data:image/png;base64,iVBORw0KGgo=';
      if (this.onload) this.onload();
    }, 0);
  }
};

// navigator.onLine 可控（node 自带的 navigator 是只读的，包一层）
let online = true;
try {
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      get onLine() {
        return online;
      },
    },
    configurable: true,
  });
} catch {
  // 老版本 node 没有 navigator 时直接定义
  if (!globalThis.navigator) globalThis.navigator = {};
  Object.defineProperty(globalThis.navigator, 'onLine', { get: () => online, configurable: true });
}

const { fetchText, fetchImageAsDataUrl, FetchError, FETCH_ERROR_CODES, describeFetchError } =
  await import('../src/utils/httpClient.js');

let passed = 0;
const check = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    console.error(`  ✗ ${name}`);
    console.error(error && error.stack ? error.stack : error);
    process.exitCode = 1;
  }
};

const expectCode = async (fn, code, status = 0) => {
  try {
    await fn();
    assert.fail(`应当抛出 ${code}`);
  } catch (error) {
    assert.ok(
      error instanceof FetchError,
      `应当是 FetchError，实际 ${error && error.constructor.name}`,
    );
    assert.equal(error.code, code);
    if (status) assert.equal(error.status, status);
  }
};

await check('成功：fetchText 返回 { status, text }', async () => {
  fetchImpl = async () => ({ status: 200, text: async () => '正文' });
  const result = await fetchText('https://mp.weixin.qq.com/s/abc');
  assert.deepEqual(result, { status: 200, text: '正文' });
});

await check('成功：fetchImageAsDataUrl 经代理取图并转 dataURL', async () => {
  fetchImpl = async () => ({ status: 200, blob: async () => ({}) });
  const dataUrl = await fetchImageAsDataUrl('https://imgs.cnshufa.com/image/vol1/p01.jpg');
  assert.match(dataUrl, /^data:image\/png;base64,/);
});

await check('超时 → TIMEOUT（fetch 桩响应 abort）', async () => {
  fetchImpl = (url, options) =>
    new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () =>
        reject(new DOMException('The operation was aborted.', 'AbortError')),
      );
    });
  await expectCode(
    () => fetchText('https://example.com/x', { timeoutMs: 40 }),
    FETCH_ERROR_CODES.TIMEOUT,
  );
});

await check('断网（TypeError + onLine=false）→ OFFLINE', async () => {
  online = false;
  fetchImpl = async () => {
    throw new TypeError('Failed to fetch');
  };
  await expectCode(() => fetchText('https://example.com/x'), FETCH_ERROR_CODES.OFFLINE);
  online = true;
});

await check('在线但连接失败（TypeError）→ NETWORK', async () => {
  online = true;
  fetchImpl = async () => {
    throw new TypeError('Failed to fetch');
  };
  await expectCode(() => fetchText('https://example.com/x'), FETCH_ERROR_CODES.NETWORK);
});

await check('403 → BLOCKED（防盗链），带 status', async () => {
  fetchImpl = async () => ({ status: 403, text: async () => '', blob: async () => ({}) });
  await expectCode(
    () => fetchImageAsDataUrl('https://imgs.cnshufa.com/x.jpg'),
    FETCH_ERROR_CODES.BLOCKED,
    403,
  );
});

await check('451 → BLOCKED；500 → HTTP', async () => {
  fetchImpl = async () => ({ status: 451, text: async () => '' });
  await expectCode(() => fetchText('https://example.com/x'), FETCH_ERROR_CODES.BLOCKED, 451);
  fetchImpl = async () => ({ status: 500, text: async () => '' });
  await expectCode(() => fetchText('https://example.com/x'), FETCH_ERROR_CODES.HTTP, 500);
});

await check('外部 signal 取消 → CANCEL（先于超时分类）', async () => {
  const controller = new AbortController();
  fetchImpl = (url, options) =>
    new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new TypeError('Failed to fetch')));
    });
  const pending = fetchText('https://example.com/x', {
    timeoutMs: 10000,
    signal: controller.signal,
  });
  controller.abort();
  await expectCode(() => pending, FETCH_ERROR_CODES.CANCEL);
});

await check('describeFetchError：中文文案映射', () => {
  assert.equal(describeFetchError(new FetchError('TIMEOUT', 'x')), '请求超时，请重试');
  assert.equal(describeFetchError(new FetchError('OFFLINE', 'x')), '当前已断网，请检查网络连接');
  assert.equal(describeFetchError(new FetchError('HTTP', 'x', 502)), '服务端返回错误(502)');
  assert.equal(
    describeFetchError(new FetchError('BLOCKED', 'x')),
    '来源站点拒绝了这次访问（防盗链或访问限制）',
  );
  // 非 FetchError 保留原始 message；无 message 给兜底文案
  assert.equal(describeFetchError(new Error('这一页没有图片')), '这一页没有图片');
  assert.equal(describeFetchError(undefined), '网络请求失败');
});

console.log(`\nhttpClient: ${passed} passed${process.exitCode ? '，存在失败' : ''}`);
