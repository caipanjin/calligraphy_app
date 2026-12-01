/**
 * 极简 CDP 客户端（Node 24 原生 WebSocket，无依赖）
 * 只实现本项目 E2E 需要的能力：开页面、求值、等条件、截图。
 */

const BASE = process.env.CDP_BASE || 'http://127.0.0.1:9222';

const httpJson = async (path, method = 'GET') => {
  const res = await fetch(BASE + path, { method });
  if (!res.ok) throw new Error(`${path} → ${res.status}`);
  return res.json();
};

export const newPage = async (url) => {
  // Chrome 111+ 要求 /json/new 必须用 PUT（GET 会返回 405）
  const target = await httpJson(`/json/new?${encodeURIComponent(url)}`, 'PUT');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  let id = 0;
  const pending = new Map();
  const events = [];

  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else resolve(msg.result);
    } else if (msg.method) {
      events.push(msg);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      id += 1;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 45000);
    });

  await send('Runtime.enable');
  await send('Page.enable');

  /** 在页面里执行函数并取回 JSON 结果 */
  const evaluate = async (fn, ...args) => {
    const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails;
      throw new Error(`page error: ${detail.exception?.description || detail.text}`);
    }
    return result.result.value;
  };

  /** 轮询直到 predicate 返回真值（在页面里求值） */
  const waitFor = async (fn, { timeout = 30000, interval = 250, label = 'condition' } = {}) => {
    const started = Date.now();
    let last;
    while (Date.now() - started < timeout) {
      // 必须显式转成布尔：predicate 常返回 DOM 元素，
      // returnByValue 序列化 DOM 会报 "Object reference chain is too long"
      last = await evaluate((src) => {
        const predicate = new Function(`return (${src})`)();
        return Boolean(predicate());
      }, fn.toString());
      if (last) return last;
      await new Promise((r) => setTimeout(r, interval));
    }
    throw new Error(`等待超时：${label}`);
  };

  const screenshot = async (path) => {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    const fs = await import('node:fs/promises');
    await fs.writeFile(path, Buffer.from(data, 'base64'));
    return path;
  };

  const close = async () => {
    try {
      ws.close();
    } catch {
      /* 忽略 */
    }
    try {
      await httpJson(`/json/close/${target.id}`);
    } catch {
      /* 忽略 */
    }
  };

  return { send, evaluate, waitFor, screenshot, close, events };
};
