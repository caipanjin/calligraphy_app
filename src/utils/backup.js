/**
 * 数据备份与恢复（纯本地应用的生命线：换机 / 重装即全丢，导出文件是唯一出路）
 *
 * 备份 = 全部 IndexedDB store 打包成一个 JSON：
 *   albums / pages / thumbs / meta（字帖主体）
 *   segmentations / segmentationSettings（切分缓存与布局偏好）
 *   practiceRecords / practiceDaily（练习记录）
 *
 * 导入按 id 合并：备份里有的、本地没有的补进来；同 id 本地已有则保留本地版本。
 * 这样导入永远不会删数据，重复导入也幂等。
 *
 * 交付方式：
 * - Web：Blob 下载 / <input type=file> 选择
 * - Capacitor 原生：Filesystem 写入 Cache 再 Share 出去；导入走同一 <input>
 */

import { readAll, PAGE_STORE, blobToDataUrl } from './albumStore.js';
import { SEGMENT_STORE, SETTINGS_STORE } from './segmentCache.js';
import { PRACTICE_STORE, DAILY_STORE } from './practiceStore.js';

export const BACKUP_VERSION = 1;

const ALBUM_STORE = 'albums';
const THUMB_STORE = 'thumbs';
const META_STORE = 'meta';

/** 备份覆盖的 store 顺序无意义，导入各自独立 */
export const BACKUP_STORES = [
  ALBUM_STORE,
  PAGE_STORE,
  THUMB_STORE,
  META_STORE,
  SEGMENT_STORE,
  SETTINGS_STORE,
  PRACTICE_STORE,
  DAILY_STORE,
];

const recordIsInvalid = (record) =>
  !record || typeof record.id === 'undefined' || record.id === null;

/** 导出：读取全部 store 打包 JSON 字符串。空库也允许导出（例如只导布局设置）。 */
export const exportBackup = async (db) => {
  if (!db) throw new Error('数据库未就绪');
  const stores = {};
  for (const name of BACKUP_STORES) {
    if (!db.objectStoreNames.contains(name)) continue;
    let records = await readAll(db, name);
    if (name === PAGE_STORE) {
      // 原图在库里是 Blob，JSON 备份要转回 dataUrl 字符串；
      // 导入后由 readPage 的惰性迁移转回 Blob
      records = await Promise.all(
        records.map(async (record) =>
          record && record.blob instanceof Blob
            ? { id: record.id, albumId: record.albumId, dataUrl: await blobToDataUrl(record.blob) }
            : record,
        ),
      );
    }
    // 原图是体积大头，缺 id 的脏数据直接跳过
    stores[name] = records.filter((record) => !recordIsInvalid(record));
  }
  return JSON.stringify({
    app: 'calligraphy-app',
    backupVersion: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    stores,
  });
};

/** 导出文件名：书法临摹备份-20261201.json */
export const backupFileName = (now = new Date()) => {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `书法临摹备份-${y}${m}${d}.json`;
};

const readBackupJson = (raw) => {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('备份文件不是有效的 JSON');
  }
  if (!parsed || parsed.app !== 'calligraphy-app' || !parsed.stores) {
    throw new Error('这不是本应用导出的备份文件');
  }
  if (typeof parsed.backupVersion !== 'number' || parsed.backupVersion > BACKUP_VERSION) {
    throw new Error('备份文件来自更新版本的应用，请先升级应用');
  }
  return parsed;
};

/**
 * 导入合并：返回 { imported: {store: n}, skipped: {store: n} }。
 * 逐条 get→put 在一个 store 一个事务里完成；同 id 保留本地版本（本地优先，
 * 避免导入旧备份覆盖刚练出的记录）。
 */
export const importBackup = (db, raw) =>
  new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = readBackupJson(raw);
    } catch (error) {
      reject(error);
      return;
    }

    const storeNames = BACKUP_STORES.filter(
      (name) => parsed.stores[name] && db.objectStoreNames.contains(name),
    );
    if (storeNames.length === 0) {
      resolve({ imported: {}, skipped: {} });
      return;
    }

    let transaction;
    try {
      transaction = db.transaction(storeNames, 'readwrite');
    } catch (error) {
      reject(error);
      return;
    }

    const imported = {};
    const skipped = {};

    storeNames.forEach((name) => {
      const store = transaction.objectStore(name);
      const records = Array.isArray(parsed.stores[name]) ? parsed.stores[name] : [];
      imported[name] = 0;
      skipped[name] = 0;
      records.forEach((record) => {
        if (recordIsInvalid(record)) {
          skipped[name] += 1;
          return;
        }
        const getRequest = store.get(record.id);
        getRequest.onsuccess = () => {
          if (getRequest.result) {
            skipped[name] += 1;
          } else {
            store.put(record);
            imported[name] += 1;
          }
        };
        getRequest.onerror = () => {
          skipped[name] += 1;
        };
      });
    });

    transaction.oncomplete = () => resolve({ imported, skipped });
    transaction.onerror = () => reject(transaction.error || new Error('导入写入失败'));
    transaction.onabort = () => reject(transaction.error || new Error('导入被中止'));
  });

/** 汇总文案：新增 3 本字帖 · 41 页 · 12 条切分 */
const LABELS = {
  albums: '本字帖',
  pages: '页原图',
  thumbs: '页缩略图',
  segmentations: '条切分',
  practiceRecords: '条练习记录',
  practiceDaily: '天统计',
  segmentationSettings: '份布局设置',
  meta: '项指针',
};

export const summarizeImported = (imported) => {
  const parts = BACKUP_STORES.filter((name) => (imported[name] || 0) > 0).map(
    (name) => `${imported[name]}${LABELS[name] || '条'}`,
  );
  return parts.length > 0 ? parts.join('、') : '没有需要导入的新数据（备份与当前数据一致）';
};

/* ---------------- 交付方式 ---------------- */

/** Web：触发浏览器下载 */
export const downloadBackupFile = (json, fileName = backupFileName()) => {
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

/** 原生：写入 Cache 目录后调系统分享面板；不可用时返回 false 走 Web 下载 */
export const shareBackupFile = async (json, fileName = backupFileName()) => {
  try {
    const [{ Filesystem, Directory, Encoding }, { Share }] = await Promise.all([
      import('@capacitor/filesystem'),
      import('@capacitor/share'),
    ]);
    const result = await Filesystem.writeFile({
      path: fileName,
      data: json,
      directory: Directory.Cache,
      encoding: Encoding.UTF8,
    });
    await Share.share({
      title: fileName,
      url: result.uri,
      dialogTitle: '分享备份文件',
    });
    return true;
  } catch (error) {
    // 用户在分享面板点了取消也走这里——不报错，但也不需要 Web 下载兜底
    if (error && /cancel/i.test(String(error.message))) return true;
    return false;
  }
};
