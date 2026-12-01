/**
 * 从图片提取主色调色板（供「指定字色 / 纸色」人工选色用）。
 *
 * 思路：缩小到 240px 分析图后按 16 级/通道做颜色分桶计数，再贪心去重
 * （通道差 < 24 视为同色），按占比取前 N 个。书法字帖通常 2-4 个主色：
 * 纸色、墨色、印章红、装裱/格子色——正好覆盖用户要区分的类别。
 */

/** @returns {Array<{r:number,g:number,b:number,hex:string,share:number}>} 按 share 降序 */
export const extractPalette = (img, maxSize = 240, topN = 6) => {
  const naturalWidth = img.naturalWidth || img.width;
  const naturalHeight = img.naturalHeight || img.height;
  const ratio = Math.min(1, maxSize / Math.max(naturalWidth, naturalHeight));
  const width = Math.max(1, Math.round(naturalWidth * ratio));
  const height = Math.max(1, Math.round(naturalHeight * ratio));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, width, height);
  const { data } = ctx.getImageData(0, 0, width, height);
  // 释放 backing store（iOS 上这块内存不会随函数返回立刻归还）
  canvas.width = 0;
  canvas.height = 0;

  const bins = new Map();
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] < 128) continue; // 跳过透明像素
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const bin = bins.get(key);
    if (bin) {
      bin.count += 1;
      bin.r += r;
      bin.g += g;
      bin.b += b;
    } else {
      bins.set(key, { count: 1, r, g, b });
    }
  }

  const total = width * height;
  const sorted = [...bins.values()].sort((a, b) => b.count - a.count);
  const palette = [];
  for (const bin of sorted) {
    if (palette.length >= topN) break;
    const r = Math.round(bin.r / bin.count);
    const g = Math.round(bin.g / bin.count);
    const b = Math.round(bin.b / bin.count);
    // 贪心去重：与已选颜色太接近的桶跳过（缩小图上同一笔字会裂成多个相邻桶）
    if (
      palette.some(
        (c) => Math.abs(c.r - r) < 24 && Math.abs(c.g - g) < 24 && Math.abs(c.b - b) < 24,
      )
    ) {
      continue;
    }
    palette.push({
      r,
      g,
      b,
      hex: `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`,
      share: bin.count / total,
    });
  }
  return palette;
};
