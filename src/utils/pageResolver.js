/**
 * 云端字帖的按需取页
 *
 * 设计要点：
 *  - 字帖里只存 { volId, img } 引用，打开哪页才下载哪页（磁盘与内存都省）。
 *  - 下载成功后立刻降采样 + 生成缩略图，并回写 IndexedDB，下次打开直接命中。
 *  - 同一页并发打开时共用同一个 Promise，避免重复下载。
 *  - 失败不缓存失败态：用户重试应该真的重试，而不是命中上次的错误。
 */
import { pageImageUrl, SHUFA_REFERER } from './cnshufa.js';
import { fetchImageAsDataUrl } from './httpClient.js';
import { downscaleImage } from './downscale.js';
import { buildThumbnail } from './thumbnail.js';
import { cachePageImage, PAGE_SOURCE_SHUFA, readPage } from './albumStore.js';

/** 同一页正在下载中的 Promise，防止连点/翻页时重复请求 */
const inflight = new Map();

const estimateSize = (dataUrl) => {
  const index = typeof dataUrl === 'string' ? dataUrl.indexOf(',') : -1;
  if (index < 0) return 0;
  return Math.floor(((dataUrl.length - index - 1) * 3) / 4);
};

/**
 * 取一页的完整 dataURL：本地有就直接返回，没有就按引用下载并缓存。
 *
 * @param {IDBDatabase} db
 * @param {{id, albumId?, volId?, img?, source?}} page 页元数据
 * @returns {Promise<{dataUrl: string, fromCache: boolean}>}
 */
export const resolvePageImage = async (db, page) => {
  if (!page || !page.id) throw new Error('页不存在');

  const cached = await readPage(db, page.id);
  if (cached && cached.dataUrl) {
    return { dataUrl: cached.dataUrl, fromCache: true };
  }

  if (page.source !== PAGE_SOURCE_SHUFA || !page.volId || !page.img) {
    throw new Error('这一页没有图片');
  }

  const key = `${page.volId}/${page.img}`;
  if (inflight.has(key)) {
    const dataUrl = await inflight.get(key);
    return { dataUrl, fromCache: false };
  }

  const task = (async () => {
    const raw = await fetchImageAsDataUrl(pageImageUrl(page.volId, page.img), {
      referer: SHUFA_REFERER,
      timeoutMs: 30000,
    });
    if (!raw) throw new Error('下载失败');
    // 原图常见 5000×4000 / 3MB，先压到长边 2400 再入库，与本地导入一致
    const dataUrl = await downscaleImage(raw);
    const thumb = await buildThumbnail(dataUrl);
    if (page.albumId) {
      await cachePageImage(db, page.albumId, page.id, {
        dataUrl,
        size: estimateSize(dataUrl),
        thumb,
      });
    }
    return dataUrl;
  })();

  inflight.set(key, task);
  try {
    const dataUrl = await task;
    return { dataUrl, fromCache: false };
  } finally {
    inflight.delete(key);
  }
};

/** 仅供测试：清掉进行中的下载记录 */
export const __clearInflight = () => inflight.clear();
