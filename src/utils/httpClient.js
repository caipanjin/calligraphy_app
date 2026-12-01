/**
 * 网络请求封装
 *
 * 公众号文章页没有开放 CORS 头，浏览器里直接 fetch 会被拦截。
 * 因此在原生环境用 CapacitorHttp（走原生层，不受同源策略限制），
 * 在浏览器开发环境回退到普通 fetch（配合 dev server 代理）。
 */
import { Capacitor, CapacitorHttp } from '@capacitor/core';

const isNative = () => {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
};

/** 判断是否跑在 Web（浏览器）环境 */
export const isWeb = () => !isNative();

/* ---------------- 错误分类 ----------------
 * 网络失败不都是「网络不好」：超时要提示重试、断网要提示检查网络、
 * 403/451 多半是防盗链（Web 下没有代理时正常）。UI 按 code 给对应文案。
 */
export const FETCH_ERROR_CODES = {
  TIMEOUT: 'TIMEOUT', // 超过 timeoutMs 没有响应
  OFFLINE: 'OFFLINE', // navigator.onLine === false，明确断网
  NETWORK: 'NETWORK', // 连接失败 / DNS / 代理不可达
  HTTP: 'HTTP', // 服务端返回 4xx/5xx
  BLOCKED: 'BLOCKED', // 403/451，防盗链或访问限制
  CANCEL: 'CANCEL', // 调用方主动取消（外部 signal）
};

export class FetchError extends Error {
  constructor(code, message, status = 0) {
    super(message);
    this.name = 'FetchError';
    this.code = code;
    this.status = status;
  }
}

/** 把任意抛错转成用户能看懂的一句话（保留原始 message 兜底） */
export const describeFetchError = (error) => {
  if (error instanceof FetchError) {
    switch (error.code) {
      case FETCH_ERROR_CODES.TIMEOUT:
        return '请求超时，请重试';
      case FETCH_ERROR_CODES.OFFLINE:
        return '当前已断网，请检查网络连接';
      case FETCH_ERROR_CODES.NETWORK:
        return '网络连接失败，请稍后重试';
      case FETCH_ERROR_CODES.BLOCKED:
        return '来源站点拒绝了这次访问（防盗链或访问限制）';
      case FETCH_ERROR_CODES.CANCEL:
        return '已取消';
      default:
        break;
    }
    if (error.status >= 400) return `服务端返回错误(${error.status})`;
  }
  return error && error.message ? error.message : '网络请求失败';
};

/**
 * 给 fetch 套上超时 + 外部取消信号。
 * 返回的 signal 传给 fetch；超时或外部 signal 中止时抛 FetchError。
 *
 * @param {string} url
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<Response>}
 */
const fetchWithGuards = async (url, { timeoutMs = 20000, signal } = {}) => {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  let timer = null;
  const onExternalAbort = () => {
    if (controller) controller.abort(signal.reason);
  };
  if (controller) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException(`timeout after ${timeoutMs}ms`, 'TimeoutError'));
    }, timeoutMs);
    if (signal) {
      if (signal.aborted) onExternalAbort();
      else signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  try {
    return await fetch(url, controller ? { signal: controller.signal } : undefined);
  } catch (error) {
    if (signal && signal.aborted) throw new FetchError(FETCH_ERROR_CODES.CANCEL, '已取消');
    if (timedOut) throw new FetchError(FETCH_ERROR_CODES.TIMEOUT, `请求超时（${timeoutMs}ms）`);
    // fetch 抛 TypeError = 连接层失败（断网 / DNS / 代理挂了）
    if (error instanceof TypeError) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new FetchError(FETCH_ERROR_CODES.OFFLINE, '当前已断网');
      }
      throw new FetchError(FETCH_ERROR_CODES.NETWORK, '网络连接失败');
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && controller) signal.removeEventListener('abort', onExternalAbort);
  }
};

/** 非 2xx 状态转 FetchError：403/451 归为防盗链，其余归为 HTTP */
const ensureOk = (response) => {
  if (response.status === 403 || response.status === 451) {
    throw new FetchError(
      FETCH_ERROR_CODES.BLOCKED,
      `访问被拒绝(${response.status})`,
      response.status,
    );
  }
  if (response.status < 200 || response.status >= 300) {
    throw new FetchError(FETCH_ERROR_CODES.HTTP, `下载失败(${response.status})`, response.status);
  }
};

/** 原生层（CapacitorHttp）错误统一分类：它没有 fetch 的 TypeError 语义 */
const wrapNativeError = (error, timeoutMs) => {
  const message = error && error.message ? String(error.message) : '';
  if (/timed?\s?out|timeout/i.test(message)) {
    return new FetchError(FETCH_ERROR_CODES.TIMEOUT, `请求超时（${timeoutMs}ms）`);
  }
  if (/abort|cancel/i.test(message)) {
    return new FetchError(FETCH_ERROR_CODES.CANCEL, '已取消');
  }
  return new FetchError(FETCH_ERROR_CODES.NETWORK, message || '网络连接失败');
};

/**
 * 以文本形式 GET 一个 URL
 * 原生：CapacitorHttp（无 CORS 限制）
 * Web：fetch（开发时由 vite 代理转发）
 *
 * headers 用于覆盖默认请求头（如 cnshufa 需要自己的 Referer/UA）。
 *
 * @param {string} url
 * @param {{ timeoutMs?: number, headers?: Record<string, string>, signal?: AbortSignal }} [options]
 * @returns {Promise<{ status: number, text: string }>}
 */
export const fetchText = async (url, { timeoutMs = 20000, headers, signal } = {}) => {
  if (isNative()) {
    let response;
    try {
      response = await CapacitorHttp.get({
        url,
        // 微信有风控：实测只有带「完整桌面浏览器请求头」才会返回正文，
        // 否则 302 跳到验证码页（wappoc_appmsgcaptcha）。微信 UA 反而会被拦。
        headers: headers || WECHAT_ARTICLE_HEADERS,
        readTimeout: timeoutMs,
        connectTimeout: timeoutMs,
        responseType: 'text',
      });
    } catch (error) {
      throw wrapNativeError(error, timeoutMs);
    }
    return {
      status: response.status,
      text: typeof response.data === 'string' ? response.data : String(response.data),
    };
  }

  // 浏览器开发环境：经 vite 代理转发，避开 CORS
  // 注意：实测**不能带任何自定义请求头**。带了 Accept 也会被微信返回精简页；
  // 裸 fetch 才稳定拿到正文。真实的浏览器头由 vite 代理在服务端注入。
  const proxied = toDevProxyUrl(url);
  const response = await fetchWithGuards(proxied, { timeoutMs, signal });
  ensureOk(response);
  return { status: response.status, text: await response.text() };
};

/**
 * 把图片下载为 base64 data URL
 * 原生：CapacitorHttp 取二进制
 * Web：fetch + FileReader
 *
 * referer：防盗链站点（如 cnshufa 图床）要求携带来源页地址，
 *          不传则沿用公众号的 Referer。
 *
 * @param {string} url
 * @param {{ timeoutMs?: number, referer?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<string>} data URL
 */
export const fetchImageAsDataUrl = async (url, { timeoutMs = 25000, referer, signal } = {}) => {
  if (isNative()) {
    let response;
    try {
      response = await CapacitorHttp.get({
        url,
        headers: { Referer: referer || 'https://mp.weixin.qq.com/' },
        readTimeout: timeoutMs,
        connectTimeout: timeoutMs,
        responseType: 'arraybuffer',
      });
    } catch (error) {
      throw wrapNativeError(error, timeoutMs);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new FetchError(
        response.status === 403 || response.status === 451
          ? FETCH_ERROR_CODES.BLOCKED
          : FETCH_ERROR_CODES.HTTP,
        `下载失败(${response.status})`,
        response.status,
      );
    }
    // CapacitorHttp 在 arraybuffer 模式下返回的是 base64 字符串；
    // 某些平台/版本会返回真正的 ArrayBuffer，两种都要处理。
    const base64 =
      typeof response.data === 'string' ? response.data : arrayBufferToBase64(response.data);
    // MIME 以文件魔数为准（微信 URL 的 wx_fmt 偶尔与实际格式不一致，
    // 用错 MIME 会导致 WebView 无法解码图片）
    const mime = sniffMimeFromBase64(base64) || guessMimeFromUrl(url);
    return `data:${mime};base64,${base64}`;
  }

  const response = await fetchWithGuards(toDevProxyUrl(url), { timeoutMs, signal });
  ensureOk(response);
  const blob = await response.blob();
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(/** @type {string} */ (reader.result));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(blob);
  });
};

/** 抓公众号正文所需的请求头（缺一项就可能被风控拦到验证码页） */
export const WECHAT_ARTICLE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  'Upgrade-Insecure-Requests': '1',
};

/**
 * 浏览器开发环境：把公众号 / 字帖站域名换成 vite 代理前缀
 *
 * 导出是给「直接把 URL 塞进 <img src>」的场景用的：
 * 字帖图床有 Referer 白名单，浏览器 <img> 发不出自定义 Referer，
 * 必须换成同源的 /shufa-img 才能取到图。
 *
 * ⚠️ 代理只存在于 dev server（vite server.proxy）。所以字帖库的图片
 * 在「Web 生产构建」里没有代理可用 —— 本项目的 Web 形态只用于开发调试，
 * 正式形态是 Capacitor 原生（走 CapacitorHttp + 自定义 Referer）。
 */
export const toDevProxyUrl = (url) => {
  if (url.includes('mp.weixin.qq.com')) {
    return url
      .replace('https://mp.weixin.qq.com', '/wx-proxy')
      .replace('http://mp.weixin.qq.com', '/wx-proxy');
  }
  if (url.includes('mmbiz.qpic.cn')) {
    return url
      .replace('https://mmbiz.qpic.cn', '/wx-img')
      .replace('http://mmbiz.qpic.cn', '/wx-img');
  }
  // 图床（含非标端口 8443）：/shufa-img/image/{volId}/p01.jpg
  if (url.includes('imgs.cnshufa.com')) {
    return url
      .replace(/^https?:\/\/imgs\.cnshufa\.com(:8443)?/, '/shufa-img')
      .replace(/^https?:\/\/img\.cnshufa\.com(:8443)?/, '/shufa-img');
  }
  // 站点页面：/shufa/zuopin/xxx.html
  if (url.includes('cnshufa.com')) {
    return url.replace(/^https?:\/\/(www\.)?cnshufa\.com/, '/shufa');
  }
  return url;
};

/** 用文件头魔数判断真实图片格式（比 URL 参数可靠） */
const sniffMimeFromBase64 = (base64) => {
  if (typeof base64 !== 'string' || base64.length < 8) return '';
  const head = base64.slice(0, 24);
  if (head.startsWith('iVBORw0KGgo')) return 'image/png'; // 89 50 4E 47
  if (head.startsWith('/9j/')) return 'image/jpeg'; // FF D8 FF
  if (head.startsWith('R0lGOD')) return 'image/gif'; // GIF8
  if (head.startsWith('UklGR')) return 'image/webp'; // RIFF....WEBP
  return '';
};

const guessMimeFromUrl = (url) => {
  if (/wx_fmt=png/i.test(url)) return 'image/png';
  if (/wx_fmt=gif/i.test(url)) return 'image/gif';
  if (/wx_fmt=webp/i.test(url)) return 'image/webp';
  // 公众号也用 wx_fmt=jpg（不是 jpeg）
  if (/wx_fmt=jpe?g/i.test(url)) return 'image/jpeg';
  return 'image/jpeg';
};

const arrayBufferToBase64 = (buffer) => {
  const bytes =
    buffer instanceof ArrayBuffer
      ? new Uint8Array(buffer)
      : new Uint8Array(buffer.buffer || buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
};
