/**
 * IndexedDB 存储异常的统一上报。
 *
 * 背景：此前所有 IndexedDB 失败都被静默吞掉——尤其 QuotaExceededError
 * （iOS 存储满 / 隐私模式配额），用户只会发现「记录怎么没存上」而毫无提示。
 *
 * 这里只做两件事：
 * - isQuotaError：识别配额类错误（Safari 的名字不统一）
 * - notifyStorageShortage / onStorageShortage：写路径命中配额时广播，
 *   由 App 层订阅并 toast。不弹窗、不阻断，避免二次打扰。
 */

export const isQuotaError = (error) => {
  if (!error) return false;
  if (error.name === 'QuotaExceededError' || error.name === 'NS_ERROR_DOM_QUOTA_REACHED') {
    return true;
  }
  const message = String(error.message || error);
  return /quota|storage full|存储空间/i.test(message);
};

let listeners = [];

/** 上次广播的时间戳（60 秒去重窗口） */
let lastNotifiedAt = 0;

/** 写路径检测到配额不足时调用；同一分钟内多次触发只广播一次
 * @param {unknown} error
 * @returns {boolean} 是否真的广播了
 */
export const notifyStorageShortage = (error) => {
  if (!isQuotaError(error)) return false;
  const now = Date.now();
  if (lastNotifiedAt && now - lastNotifiedAt < 60_000) {
    return true;
  }
  lastNotifiedAt = now;
  listeners.forEach((listener) => {
    try {
      listener(error);
    } catch (listenerError) {
      console.error('[storageGuard] listener failed', listenerError);
    }
  });
  return true;
};

/** App 挂载时订阅；返回取消函数 */
export const onStorageShortage = (listener) => {
  listeners.push(listener);
  return () => {
    listeners = listeners.filter((item) => item !== listener);
  };
};
