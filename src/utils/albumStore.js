/**
 * 字帖数据层（IndexedDB v5）
 *
 * 模型：一个「字帖」= 一本可含多页的册子，页与页之间只在本字帖内有序。
 *
 *   albums  元数据：{ id, title, createdAt, updatedAt, coverThumb, pages: [{id, hash, size, addedAt}] }
 *   pages   图片体：{ id, albumId, blob }            ← 唯一持有完整原图的地方（Blob，省 33%）
 *   thumbs  页缩略图：{ id: pageId, thumb }         ← 240px 小图，可按需单条读
 *   meta    续练指针：{ id: 'current', albumId, pageId }
 *
 * 原图存 Blob 不存 base64 dataUrl：字符串膨胀 33%，且 iOS WebKit 会把大字符串
 * 长期驻留在 JS 堆里（jetsam 常客）。读写边界（readPage / 写入路径）负责
 * Blob ↔ dataUrl 转换；旧格式记录在读到时惰性迁移，不需要升 schema 版本。
 *
 * 关键约束：**任何读取「字帖列表」的路径都不得加载 pages store**。
 * 旧版 images store 把 20 张完整 base64 一次性 getAll 进 React state，
 * 是 iOS jetsam 的常驻基线；现在列表只读元数据，完整原图只在打开某一页时
 * 由 readPage 单条读取，返回字帖库时由 App 置空释放。
 *
 * 切分缓存 / 练习记录仍按「图片内容哈希」寻址（hashImageData），不随字帖 id 变化：
 * 同一张图放进不同字帖时共享切分与进度，删掉其中一页不会清掉另一本字帖的记录。
 * 底部分页条因此也能在完全不解码原图的情况下显示进度与缩略图。
 */
import { hashImageData } from './imageHash.js';
import { notifyStorageShortage } from './storageGuard.js';

/**
 * 字帖元数据记录（ALBUM_STORE 里的对象）。
 *
 * @typedef {object} AlbumRecord
 * @property {string} id
 * @property {string} title
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {string} coverThumb
 * @property {Array<{id: string, hash?: string, size?: number, addedAt?: number}>} pages
 * @property {string} [source] - local 或 shufa（云端引用帖）
 * @property {string} [coverUrl]
 * @property {Array<{volId: string, img: string, width?: number, height?: number}>} [refs]
 * @property {number} [downloadedAt]
 */

export const ALBUM_STORE = 'albums';
export const PAGE_STORE = 'pages';
export const THUMB_STORE = 'thumbs';
export const META_STORE = 'meta';

/** 旧版遗留的缓存表：v4 → v5 清空重建时一并清掉，不留孤儿记录 */
export const LEGACY_CACHE_STORES = [
  'segmentations',
  'segmentationSettings',
  'practiceRecords',
  'practiceDaily',
];

export const ALL_STORES = [
  ...LEGACY_CACHE_STORES,
  ALBUM_STORE,
  PAGE_STORE,
  THUMB_STORE,
  META_STORE,
];

export const MAX_ALBUMS = 20;
export const MAX_PAGES_PER_ALBUM = 30;
export const MAX_FILES_PER_IMPORT = 20;

/**
 * 云端字帖（来源为 cnshufa.com 等图床）不占本地存储：
 * 页元数据只存 { source, volId, img } 引用，打开某一页时才下载并缓存。
 * 因此页数上限与本地导入不同——882 页的《敬胜斋法帖》也能整本打开。
 */
export const MAX_CLOUD_PAGES_PER_ALBUM = 1000;

/** 页来源：'local' 表示图片体就在 pages store；'shufa' 表示按 volId/img 远程取 */
export const PAGE_SOURCE_LOCAL = 'local';
export const PAGE_SOURCE_SHUFA = 'shufa';

/** 这一页的图片体是否已经在本地（未下载的云端页需要先 resolve） */
export const isPageDownloaded = (page) => Boolean(page) && page.source !== PAGE_SOURCE_SHUFA;

const CURRENT_KEY = 'current';

const makeId = (prefix) =>
  `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;

/** 自动命名：字帖 11月5日 · 4 页 */
export const makeAlbumTitle = (pageCount, now = Date.now()) => {
  const date = new Date(now);
  const label = Number.isNaN(date.getTime())
    ? '新建'
    : `${date.getMonth() + 1}月${date.getDate()}日`;
  return `字帖 ${label} · ${pageCount} 页`;
};

const asPromise = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB 读取失败'));
  });

const txDone = (tx) =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(undefined);
    tx.onerror = () => {
      notifyStorageShortage(tx.error);
      reject(tx.error || new Error('IndexedDB 写入失败'));
    };
    tx.onabort = () => {
      notifyStorageShortage(tx.error);
      reject(tx.error || new Error('IndexedDB 写入被中止'));
    };
  });

/* ---------------- 原图 Blob 化（P1-2） ---------------- */

/** data URL → Blob。fetch data: URL 在浏览器与 Node 18+ 都可用。 */
export const dataUrlToBlob = async (dataUrl) => {
  const response = await fetch(dataUrl);
  return response.blob();
};

/** Blob → data URL。优先 FileReader；Node 测试环境退回 arrayBuffer + base64。 */
export const blobToDataUrl = async (blob) => {
  if (typeof FileReader !== 'undefined') {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error || new Error('读取 Blob 失败'));
      reader.readAsDataURL(blob);
    });
  }
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  const base64 =
    typeof btoa !== 'undefined'
      ? btoa(binary)
      : // @ts-ignore —— Buffer 是 Node 全局（node 测试环境用），浏览器 types 里没有
        Buffer.from(buffer).toString('base64');
  return `data:${blob.type || 'application/octet-stream'};base64,${base64}`;
};

/** 写入 pages store 的新格式记录（blob 字段，不带 dataUrl 字符串） */
const toPageRecord = async (id, albumId, dataUrl) => ({
  id,
  albumId,
  blob: await dataUrlToBlob(dataUrl),
});

/** 旧格式（dataUrl 字符串）→ 新格式（blob）。失败时静默放弃，下次读取再试。 */
const migratePageToBlob = (db, record) => {
  void (async () => {
    try {
      const blob = await dataUrlToBlob(record.dataUrl);
      const tx = db.transaction(PAGE_STORE, 'readwrite');
      tx.objectStore(PAGE_STORE).put({ id: record.id, albumId: record.albumId, blob });
      await txDone(tx);
    } catch (error) {
      console.warn('[albumStore] 页图 Blob 迁移失败，保留旧格式', error);
    }
  })();
};

/**
 * 数据库升级（在 onupgradeneeded 里同步调用）。
 *
 * v4 → v5 采用「清空重建」：删除旧 images store、清空遗留缓存表，
 * 用户重新导入字帖。旧数据不迁移，避免把 20 张单图硬拆成 20 本册子。
 * 全新安装（oldVersion=0）只建表，不做清理。
 *
 * @returns {boolean} 是否清掉了旧数据（供 UI 提示）
 */
export const upgradeStores = (database, transaction, oldVersion) => {
  const names = database.objectStoreNames;
  const cleared = Number(oldVersion) > 0 && Number(oldVersion) < 5;

  if (cleared) {
    if (names.contains('images')) database.deleteObjectStore('images');
    LEGACY_CACHE_STORES.forEach((name) => {
      if (names.contains(name) && transaction && transaction.objectStore) {
        transaction.objectStore(name).clear();
      }
    });
  }

  ALL_STORES.forEach((name) => {
    if (!names.contains(name)) database.createObjectStore(name, { keyPath: 'id' });
  });

  return cleared;
};

/** 读取全部字帖元数据（不含任何完整原图） */
export const readAlbums = async (db) => {
  const tx = db.transaction(ALBUM_STORE, 'readonly');
  const list = await asPromise(tx.objectStore(ALBUM_STORE).getAll());
  return (Array.isArray(list) ? list : [])
    .filter((album) => album && album.id)
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
};

export const readAlbum = async (db, albumId) => {
  const tx = db.transaction(ALBUM_STORE, 'readonly');
  const album = await asPromise(tx.objectStore(ALBUM_STORE).get(albumId));
  return album || null;
};

/** 通用 getAll：进度汇总等场景一次读完整张小表 */
export const readAll = async (db, storeName) => {
  const tx = db.transaction(storeName, 'readonly');
  const list = await asPromise(tx.objectStore(storeName).getAll());
  return Array.isArray(list) ? list : [];
};

/** 读取某一页的完整原图。调用方负责在用完后丢弃引用。 */
export const readPage = async (db, pageId) => {
  if (!pageId) return null;
  const tx = db.transaction(PAGE_STORE, 'readonly');
  const record = await asPromise(tx.objectStore(PAGE_STORE).get(pageId));
  if (!record) return null;
  if (typeof record.dataUrl === 'string') {
    // 旧格式：先原样返回（调用方马上要用），后台转 Blob 回写
    migratePageToBlob(db, record);
    return record;
  }
  if (record.blob instanceof Blob) {
    return { ...record, dataUrl: await blobToDataUrl(record.blob) };
  }
  return null;
};

/**
 * 把一页的图片体写进本地（云端页首次下载后调用）。
 * 同时更新字帖元数据里那一页的 hash / size，让切分缓存与进度统计正常寻址：
 * 未下载的云端页没有 hash，练过的字不能只靠远程引用记起来。
 */
export const cachePageImage = async (db, albumId, pageId, { dataUrl, size, thumb }) => {
  if (!dataUrl) return null;
  const hash = hashImageData(dataUrl);
  // 注意：record 转换（dataUrl→Blob）必须在事务开启前完成——
  // IndexedDB 事务在事件循环让出且无挂起请求时会自动提交，
  // 在事务里 await 异步转换会让后续 put 静默失效。
  const pageRecord = await toPageRecord(pageId, albumId, dataUrl);
  // 读改写合并进同一个事务：并发写元数据时不会互相覆盖（lost update）
  const tx = db.transaction([ALBUM_STORE, PAGE_STORE, THUMB_STORE], 'readwrite');
  const albumStore = tx.objectStore(ALBUM_STORE);
  const getReq = albumStore.get(albumId);
  let result = null;
  getReq.onsuccess = () => {
    const album = getReq.result;
    if (!album) return;
    const existing = Array.isArray(album.pages) ? album.pages : [];
    const nextPages = existing.map((page) =>
      page.id === pageId
        ? {
            ...page,
            hash,
            size: size || 0,
            // 下载完成后它就等同于本地页了
            source: PAGE_SOURCE_LOCAL,
            downloadedAt: Date.now(),
          }
        : page,
    );
    albumStore.put({
      ...album,
      pages: nextPages,
      // 封面缺失时用这一页的缩略图补上（云端字帖建帖时可能还没有任何本地图）
      coverThumb: album.coverThumb || thumb || '',
      updatedAt: Date.now(),
    });
    tx.objectStore(PAGE_STORE).put(pageRecord);
    tx.objectStore(THUMB_STORE).put({ id: pageId, thumb: thumb || '' });
    result = { ...album, pages: nextPages };
  };
  await txDone(tx);
  return result;
};

/** 按需读取单页缩略图（懒加载：只有进入可视区才调用） */
export const readThumb = async (db, pageId) => {
  if (!pageId) return '';
  const tx = db.transaction(THUMB_STORE, 'readonly');
  const record = await asPromise(tx.objectStore(THUMB_STORE).get(pageId));
  return record && typeof record.thumb === 'string' ? record.thumb : '';
};

/**
 * 新建字帖。
 * @param {IDBDatabase} db
 * @param {{ title?: string, pages?: Array<{dataUrl: string, size?: number, hash?: string, thumb?: string}>, now?: number }} [options]
 * @returns {Promise<AlbumRecord>} 新建的 album 记录
 */
export const createAlbum = async (db, { title, pages, now = Date.now() } = {}) => {
  const items = Array.isArray(pages) ? pages : [];
  if (items.length === 0) throw new Error('字帖至少要有一页');

  const albumId = makeId('album');
  const entries = await Promise.all(
    items.map(async (item, index) => ({
      id: makeId('page'),
      order: index,
      hash: item.hash || hashImageData(item.dataUrl),
      size: item.size || 0,
      addedAt: now,
      record: await toPageRecord(null, albumId, item.dataUrl),
      thumb: item.thumb || '',
    })),
  );

  const album = {
    id: albumId,
    title: title || makeAlbumTitle(entries.length, now),
    createdAt: now,
    updatedAt: now,
    coverThumb: entries[0].thumb || '',
    pages: entries.map((entry) => ({
      id: entry.id,
      hash: entry.hash,
      size: entry.size,
      addedAt: entry.addedAt,
    })),
  };

  const tx = db.transaction([ALBUM_STORE, PAGE_STORE, THUMB_STORE], 'readwrite');
  tx.objectStore(ALBUM_STORE).put(album);
  entries.forEach((entry) => {
    tx.objectStore(PAGE_STORE).put({ ...entry.record, id: entry.id, albumId });
    tx.objectStore(THUMB_STORE).put({ id: entry.id, thumb: entry.thumb });
  });
  await txDone(tx);
  return album;
};

/**
 * 新建「云端字帖」：只存页引用，不下载任何图片。
 *
 * 与 createAlbum 的关键差别：这里不写 pages store，也不生成缩略图——
 * 用户只是把一本 882 页的册页加进书库，真正打开某一页时才 resolve。
 *
 * @param {IDBDatabase} db
 * @param {{ title?: string, refs?: Array<{volId: string, img: string, width?: number, height?: number}>, source?: string, coverUrl?: string, now?: number }} [options]
 * @returns {Promise<AlbumRecord>} 新建的云端 album 记录
 */
export const createCloudAlbum = async (
  db,
  { title, refs, source = PAGE_SOURCE_SHUFA, coverUrl = '', now = Date.now() } = {},
) => {
  const items = Array.isArray(refs) ? refs : [];
  if (items.length === 0) throw new Error('字帖至少要有一页');

  const albumId = makeId('album');
  const pages = items.map((item, index) => ({
    id: makeId('page'),
    order: index,
    source,
    volId: item.volId || '',
    img: item.img || '',
    width: item.width || 0,
    height: item.height || 0,
    // 未下载：没有 hash、size 为 0，进度与切分缓存都要等真正下载后才建立
    hash: '',
    size: 0,
    addedAt: now,
  }));

  const album = {
    id: albumId,
    title: title || makeAlbumTitle(pages.length, now),
    createdAt: now,
    updatedAt: now,
    // 云端字帖的封面直接用远程图，Library 里按防盗链规则渲染
    coverUrl: coverUrl || '',
    coverThumb: '',
    cloud: true,
    source,
    pages,
  };

  const tx = db.transaction(ALBUM_STORE, 'readwrite');
  tx.objectStore(ALBUM_STORE).put(album);
  await txDone(tx);
  return album;
};

/** 往已有字帖追加页 */
export const addPages = async (db, albumId, pages, now = Date.now()) => {
  if (!db) throw new Error('字帖不存在');
  const items = Array.isArray(pages) ? pages : [];
  if (items.length === 0) return null;

  // 页记录转换（dataUrl→Blob）必须在事务外完成，避免事务内 await 让出导致自动提交
  const entries = await Promise.all(
    items.map(async (item, _index) => ({
      id: makeId('page'),
      hash: item.hash || hashImageData(item.dataUrl),
      size: item.size || 0,
      addedAt: now,
      record: await toPageRecord(null, albumId, item.dataUrl),
      thumb: item.thumb || '',
    })),
  );

  // 读改写合并进同一个事务：并发写入时不会互相覆盖（lost update）
  const tx = db.transaction([ALBUM_STORE, PAGE_STORE, THUMB_STORE], 'readwrite');
  const albumStore = tx.objectStore(ALBUM_STORE);
  const getReq = albumStore.get(albumId);
  let result = null;
  getReq.onsuccess = () => {
    const album = getReq.result;
    if (!album) return;
    const existing = Array.isArray(album.pages) ? album.pages : [];
    const next = {
      ...album,
      updatedAt: now,
      coverThumb: album.coverThumb || entries[0].thumb || '',
      pages: [
        ...existing,
        ...entries.map((entry, index) => ({
          id: entry.id,
          hash: entry.hash,
          size: entry.size,
          addedAt: entry.addedAt,
          order: existing.length + index,
        })),
      ],
    };
    albumStore.put(next);
    entries.forEach((entry) => {
      tx.objectStore(PAGE_STORE).put({ ...entry.record, id: entry.id, albumId });
      tx.objectStore(THUMB_STORE).put({ id: entry.id, thumb: entry.thumb });
    });
    result = next;
  };
  await txDone(tx);
  if (!result) throw new Error('字帖不存在');
  return result;
};

/** 删除单页；只剩一页时拒绝，避免留下空字帖 */
export const deletePage = async (db, albumId, pageId) => {
  // 读改写合并进同一个事务（lost update 防护）
  const tx = db.transaction([ALBUM_STORE, PAGE_STORE, THUMB_STORE], 'readwrite');
  const albumStore = tx.objectStore(ALBUM_STORE);
  const getReq = albumStore.get(albumId);
  let result = null;
  getReq.onsuccess = () => {
    const album = getReq.result;
    if (!album) return;
    const existing = Array.isArray(album.pages) ? album.pages : [];
    const nextPages = existing.filter((page) => page.id !== pageId);
    if (nextPages.length === 0 || nextPages.length === existing.length) {
      // 只剩一页时拒绝（避免空字帖）/ 页不存在：原样返回，不写库
      result = album;
      return;
    }
    albumStore.put({ ...album, pages: nextPages, updatedAt: Date.now() });
    tx.objectStore(PAGE_STORE).delete(pageId);
    tx.objectStore(THUMB_STORE).delete(pageId);
    result = { ...album, pages: nextPages };
  };
  await txDone(tx);
  return result;
};

/**
 * 删除整本字帖及其所有页。
 * 刻意不清理按图片哈希寻址的切分 / 练习记录：同一张图可能属于另一本字帖，
 * 按内容共享是既定语义；孤儿记录体量极小，可由「清空全部字帖」统一回收。
 */
export const deleteAlbum = async (db, albumId) => {
  // 读改写合并进同一个事务（lost update 防护）
  const tx = db.transaction([ALBUM_STORE, PAGE_STORE, THUMB_STORE], 'readwrite');
  const getReq = tx.objectStore(ALBUM_STORE).get(albumId);
  let ids = [];
  getReq.onsuccess = () => {
    const album = getReq.result;
    if (!album) return;
    ids = Array.isArray(album.pages) ? album.pages.map((page) => page.id) : [];
    tx.objectStore(ALBUM_STORE).delete(albumId);
    ids.forEach((id) => {
      tx.objectStore(PAGE_STORE).delete(id);
      tx.objectStore(THUMB_STORE).delete(id);
    });
  };
  await txDone(tx);
  return ids;
};

export const renameAlbum = async (db, albumId, title) => {
  const trimmed = String(title || '').trim();
  if (!trimmed) return null;
  // 读改写合并进同一个事务（lost update 防护）
  const tx = db.transaction(ALBUM_STORE, 'readwrite');
  const albumStore = tx.objectStore(ALBUM_STORE);
  const getReq = albumStore.get(albumId);
  let result = null;
  getReq.onsuccess = () => {
    const album = getReq.result;
    if (!album) return;
    const next = { ...album, title: trimmed, updatedAt: Date.now() };
    albumStore.put(next);
    result = next;
  };
  await txDone(tx);
  return result;
};

/* ---------------- 续练指针 ---------------- */

export const readCurrent = async (db) => {
  const tx = db.transaction(META_STORE, 'readonly');
  const record = await asPromise(tx.objectStore(META_STORE).get(CURRENT_KEY));
  return record && record.albumId ? record : null;
};

export const saveCurrent = async (db, { albumId, pageId }) => {
  const tx = db.transaction(META_STORE, 'readwrite');
  tx.objectStore(META_STORE).put({
    id: CURRENT_KEY,
    albumId,
    pageId,
    savedAt: Date.now(),
  });
  await txDone(tx);
};

export const clearCurrent = async (db) => {
  const tx = db.transaction(META_STORE, 'readwrite');
  tx.objectStore(META_STORE).delete(CURRENT_KEY);
  await txDone(tx);
};

/** 清空全部字帖（不动按哈希存的历史缓存，由 App 另行清理） */
export const clearAllAlbums = async (db) => {
  const tx = db.transaction([ALBUM_STORE, PAGE_STORE, THUMB_STORE, META_STORE], 'readwrite');
  [ALBUM_STORE, PAGE_STORE, THUMB_STORE, META_STORE].forEach((name) => {
    tx.objectStore(name).clear();
  });
  await txDone(tx);
};
