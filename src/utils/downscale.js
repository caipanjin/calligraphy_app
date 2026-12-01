/**
 * 大图降采样
 *
 * 为什么需要：cnshufa.com 的册页原图常见 5000×4000、单张 3MB，
 * 一本 30 页的字帖就是 ~82MB 原始字节（base64 进 IndexedDB 还要 ×4/3 ≈ 110MB）。
 * 而临摹页在手机上只显示到屏幕宽度，用不到 5000px 的原始像素；
 * 不降采样的话，几本字帖就能把存储配额吃光，解码时还会触发 iOS jetsam。
 *
 * 策略：长边压到 MAX_SIDE，JPEG 质量 0.9。
 * 书法字口需要细节，所以这个上限比缩略图（240px）高得多，只压掉冗余像素。
 */

/** 导入时保留的长边像素上限 */
export const MAX_SIDE = 2400;

/** JPEG 编码质量：0.9 在字口锐度与体积之间比较平衡 */
const QUALITY = 0.9;

const readSize = (dataUrl) =>
  new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const size = {
        width: img.naturalWidth || img.width,
        height: img.naturalHeight || img.height,
      };
      img.onload = null;
      img.onerror = null;
      img.src = '';
      resolve(size);
    };
    img.onerror = () => {
      img.onload = null;
      img.onerror = null;
      img.src = '';
      resolve({ width: 0, height: 0 });
    };
    img.src = dataUrl;
  });

/**
 * 把 data URL 的长边压到 maxSide 以内。
 *
 * 已经足够小、或解码失败时**原样返回**——降采样是优化，绝不能因为它失败就丢图。
 *
 * @param {string} dataUrl 原图 data URL
 * @param {number} maxSide 长边上限（默认 MAX_SIDE）
 * @returns {Promise<string>} 处理后的 data URL
 */
export const downscaleImage = async (dataUrl, maxSide = MAX_SIDE) => {
  if (!dataUrl || typeof dataUrl !== 'string') return dataUrl;

  const { width, height } = await readSize(dataUrl);
  if (!width || !height) return dataUrl;

  const longest = Math.max(width, height);
  if (longest <= maxSide) return dataUrl;

  const ratio = maxSide / longest;
  const targetW = Math.max(1, Math.round(width * ratio));
  const targetH = Math.max(1, Math.round(height * ratio));

  // 首选 createImageBitmap：解码时就按目标尺寸采样，不会把整张原图读进内存
  if (typeof createImageBitmap === 'function') {
    try {
      const blob = await (await fetch(dataUrl)).blob();
      const bitmap = await createImageBitmap(blob, {
        resizeWidth: targetW,
        resizeHeight: targetH,
        resizeQuality: 'high',
      });
      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        bitmap.close?.();
        return dataUrl;
      }
      // JPEG 不支持透明通道，先铺白底，否则 PNG 的透明区会变成纯黑
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, targetW, targetH);
      ctx.drawImage(bitmap, 0, 0, targetW, targetH);
      bitmap.close?.();
      const out = canvas.toDataURL('image/jpeg', QUALITY);
      canvas.width = 0;
      canvas.height = 0;
      return out && out.startsWith('data:image/') ? out : dataUrl;
    } catch {
      // 落到下面的 Image 路径
    }
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(dataUrl);
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);
        const out = canvas.toDataURL('image/jpeg', QUALITY);
        canvas.width = 0;
        canvas.height = 0;
        resolve(out && out.startsWith('data:image/') ? out : dataUrl);
      } catch {
        resolve(dataUrl);
      } finally {
        img.onload = null;
        img.onerror = null;
        img.src = '';
      }
    };
    img.onerror = () => {
      img.onload = null;
      img.onerror = null;
      img.src = '';
      resolve(dataUrl);
    };
    img.src = dataUrl;
  });
};
