/**
 * 字帖自动切分（投影法）
 *
 * 思路：书法字帖背景干净、字距规整，用「墨迹投影」找空白带来切分，
 * 不需要任何模型，毫秒级完成，结果确定。
 *
 *   竖排：先按列切（垂直投影找列间空白），再在每列内按行切
 *   横排：先按行切，再在每行内按列切
 *
 * 与 OCR 的本质区别：只回答「字在哪」，不猜「字是什么」——
 * 后者对毛笔字做不到，前者是纯几何问题。
 */

// 分析用图的最大边长（太大只影响速度，不影响切分质量）
const MAX_ANALYSIS_SIZE = 1600;
// 判定「有墨」的投影阈值：占该轴投影 90 分位值的比例
// （绝对值在实拍照片上会失效——噪点和底色不均会让空白列也被判成有墨）
const INK_RATIO = 0.15;
const INK_PERCENTILE = 0.9;
// 空白带最小宽度占比（小于它的空白视为字内笔画间隙）
const GAP_RATIO = 0.008;
// 单个字块最小边长占比
const MIN_SIZE_RATIO = 0.015;
// 单字最大边长占比（超过说明整页被当成一个字）
const MAX_SIZE_RATIO = 0.85;
// 单列大字特写的字框宽度天然接近整幅宽：550×1082 黑底「凡厥」拓片的
// 列带宽 469px，量测后框宽 473px > 0.85W(467.5)，两个正确框会被异常块
// 过滤全部删掉、返回「切分失败」。命中 isSingleWideColumn 时改用这个上限，
// 高度上限仍保持 0.85H（整页被当成一个字的高框照样被挡住）。
// v10 放宽到 1.0W：水平扩展改用列间空隙后，单列大字的笔画可合法伸到近整幅宽
// （「吝驕」拓片次字框宽 541px = 整幅），0.95W 会把这种正确框误删成 1 框。
const WIDE_COLUMN_MAX_WIDTH_RATIO = 1;
export const maxBoxWidthRatio = (singleWideColumn) =>
  singleWideColumn === true ? WIDE_COLUMN_MAX_WIDTH_RATIO : MAX_SIZE_RATIO;
// —— 高字带「空白引导切分」的护栏 ——
// 行草里单个字常明显高于列宽，旧逻辑按列宽机械等分会把一个字水平切开。
// 等分只决定「大概切几刀」，切点必须落在真实空白上；但这条规则只适用于
// 短而稀疏的带，格线字帖的长带、实心块、界面截图仍必须走原来的等分。
const SPLIT_GUIDE_MAX_PARTS = 3; // 只处理二 / 三等分
const SPLIT_GUIDE_MAX_BAND_RATIO = 3.2; // 带高不超过 3.2×列宽
const SPLIT_GUIDE_MAX_DENSITY = 0.35; // 整带墨迹占比上限（超过则投影低谷不可信）
const SPLIT_GUIDE_BLANK_RATIO = 0.05; // 行投影 ≤ 列宽 5% 视为空白行
const SPLIT_GUIDE_MIN_BLANK_RUN = 2; // 连续空白至少 2 行才算字间空白
const SPLIT_GUIDE_EDGE_RATIO = 0.45; // 空白段中点距带两端至少 0.45×列宽
const SPLIT_GUIDE_SNAP_RATIO = 0.3; // 吸附搜索半径 = 0.3×等分步长
const SPLIT_GUIDE_CUT_DENSITY = 0.15; // 切点 7 行平均墨迹 ≤ 15% 视为本来就空
const SPLIT_GUIDE_DENSITY_WINDOW = 3; // 密度窗口 ±3 行

// —— 超长字带按本列真实字距重切（v12）——
// 红底双联左联下半 5 个字挤成一条 h=818（≈4.8×列宽）的长带，字间空白只有
// 3~10px，全局 gapRow=13px 全被当成笔画间隙，旧逻辑按列宽五等分，切出 5 个
// 等高、互相重叠、横穿笔画的框。该带墨迹密度 0.518 > 0.35，blankGuidedCuts
// 的密度护栏也直接返回 null，放宽份数/带高护栏对这类图完全无效。
// 因此只在「带高 ≥4×列宽 且 等分份数 ≥4」时，用更小的 minGap 在带内重新
// 找字带；两道护栏（子带数接近等分数、每条带高接近一个字）挡住界面截图 /
// 格线字帖被误触发，不满足时完全回退原逻辑。
const REBAND_MIN_BAND_RATIO = 4;
const REBAND_GAP_RATIO = 0.02;
const REBAND_SIZE_RATIO = 0.35;
const REBAND_HEIGHT_MIN_RATIO = 0.8;
const REBAND_HEIGHT_MAX_RATIO = 1.6;

// 注意：若本文件的改动会改变「同一张图切出哪些框」，
// 必须把 src/utils/segmentCache.js 的 SEGMENT_ALGORITHM_VERSION +1，
// 否则用户装了新版仍会命中旧算法缓存，看不到新结果。
// 有真实图 golden 夹具（npm test）守住输出，升级版本时按需更新快照。

export const loadImageElement = (src) =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片加载失败'));
    img.src = src;
  });

/**
 * 释放临时 Image 持有的解码位图。
 *
 * 原图动辄 4000x4500，单份解码就要 74MB；切分链路里若不主动释放，
 * iOS WKWebView 会把这些位图留在解码缓存里，多份叠加会被系统 jetsam 杀掉。
 * 必须在读完 naturalWidth/naturalHeight 之后调用——清空 src 后这两个值会变 0。
 */
export const releaseImageElement = (img) => {
  if (!img) return;
  try {
    img.onload = null;
    img.onerror = null;
    img.src = '';
  } catch {
    /* 个别 WebView 不允许清空 src，忽略即可 */
  }
};

/** Otsu 阈值 */
export const otsuThreshold = (histogram, total) => {
  let sum = 0;
  for (let i = 0; i < 256; i += 1) sum += i * histogram[i];

  let sumB = 0;
  let weightB = 0;
  let maxVariance = 0;
  let threshold = 128;

  for (let i = 0; i < 256; i += 1) {
    weightB += histogram[i];
    if (weightB === 0) continue;
    const weightF = total - weightB;
    if (weightF === 0) break;
    sumB += i * histogram[i];
    const meanB = sumB / weightB;
    const meanF = (sum - sumB) / weightF;
    const variance = weightB * weightF * (meanB - meanF) * (meanB - meanF);
    if (variance > maxVariance) {
      maxVariance = variance;
      threshold = i;
    }
  }
  return threshold;
};

/**
 * 检测「装裱边框」：白纸黑字字帖常被深色装裱边/黑底包围，暗色占比可能 >60%，
 * 会骗过 buildInkMask 的反色判据（误当成黑底白字拓片），且边框本身被当成墨迹
 * 把图切碎。这里找出浅色纸区的包围盒，命中时把边框零化、只在纸区内算阈值。
 *
 * 四重守卫确保不误裁（实测 13 套夹具源图全部不命中）：
 *   1. 内容区面积 < 92% 全图（确实存在一圈边框，而非整幅都是纸）；
 *   2. 左右两侧都内缩 ≥4%（装裱画框的特征；排除 UI 状态栏这类单侧暗条）；
 *   3. 内容区内浅色占比 ≥50%（是大块浅色纸，而非拓片上稀疏的白色笔画）；
 *   4. 内容区外暗色占比 ≥60%（外圈确实是深色边框）。
 *
 * @param {Uint8Array} gray 灰度图
 * @param {number} width 图宽
 * @param {number} height 图高
 * @param {number} threshold 全图 Otsu 阈值（用于区分浅/暗）
 * @returns {{x0:number,y0:number,x1:number,y1:number}|null} 内容包围盒，未命中返回 null
 */
export const detectContentBorder = (gray, width, height, threshold) => {
  let x0 = width;
  let x1 = 0;
  let y0 = height;
  let y1 = 0;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if (gray[row + x] > threshold) {
        if (x < x0) x0 = x;
        if (x + 1 > x1) x1 = x + 1;
        if (y < y0) y0 = y;
        if (y + 1 > y1) y1 = y + 1;
      }
    }
  }
  if (x1 <= x0 || y1 <= y0) return null;
  const regionArea = (x1 - x0) * (y1 - y0);
  if (regionArea > width * height * 0.92) return null;
  if (!(x0 > width * 0.04 && x1 < width * 0.96)) return null;

  let lightIn = 0;
  for (let y = y0; y < y1; y += 1) {
    const row = y * width;
    for (let x = x0; x < x1; x += 1) {
      if (gray[row + x] > threshold) lightIn += 1;
    }
  }
  if (lightIn < regionArea * 0.5) return null;

  let darkOut = 0;
  let outCount = 0;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    const inY = y >= y0 && y < y1;
    for (let x = 0; x < width; x += 1) {
      if (inY && x >= x0 && x < x1) continue;
      outCount += 1;
      if (gray[row + x] < threshold) darkOut += 1;
    }
  }
  if (outCount === 0 || darkOut < outCount * 0.6) return null;
  return { x0, y0, x1, y1 };
};

/**
 * 黑底白字（拓片 / 金字帖）的内容区检测：与 detectContentBorder 镜像——
 * 找暗色像素的外接矩形，要求矩形内以暗色为主、矩形外以浅色为主。
 *
 * 典型场景：黑底黄字的拓片截图，四周带一圈白纸。白纸让「墨迹=暗像素」的
 * 判定把整圈白纸外缘一起卷进来；裁到暗色矩形后，白纸被当成背景剔除。
 *
 * @param {Uint8Array} gray 灰度图
 * @param {number} width 图宽
 * @param {number} height 图高
 * @param {number} threshold 二值化阈值（< threshold 视为暗）
 * @returns {{x0: number, y0: number, x1: number, y1: number} | null} 暗色内容区；不像「浅底包深芯」时返回 null
 */
export const detectInvertedContentBorder = (gray, width, height, threshold) => {
  let x0 = width;
  let x1 = 0;
  let y0 = height;
  let y1 = 0;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      if (gray[row + x] < threshold) {
        if (x < x0) x0 = x;
        if (x + 1 > x1) x1 = x + 1;
        if (y < y0) y0 = y;
        if (y + 1 > y1) y1 = y + 1;
      }
    }
  }
  if (x1 <= x0 || y1 <= y0) return null;
  const regionArea = (x1 - x0) * (y1 - y0);
  if (regionArea > width * height * 0.92) return null;
  // 内容区太小（比如白纸上的小黑图章/落款）不是黑底帖主体，交给白底逻辑
  if (regionArea < width * height * 0.25) return null;
  if (!(x0 > width * 0.04 && x1 < width * 0.96)) return null;

  let darkIn = 0;
  for (let y = y0; y < y1; y += 1) {
    const row = y * width;
    for (let x = x0; x < x1; x += 1) {
      if (gray[row + x] < threshold) darkIn += 1;
    }
  }
  // 内容区以暗色为主才是黑底帖；黑字白纸的主图暗色占比低，不命中
  if (darkIn < regionArea * 0.5) return null;

  let lightOut = 0;
  let outCount = 0;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    const inY = y >= y0 && y < y1;
    for (let x = 0; x < width; x += 1) {
      if (inY && x >= x0 && x < x1) continue;
      outCount += 1;
      if (gray[row + x] > threshold) lightOut += 1;
    }
  }
  if (outCount === 0 || lightOut < outCount * 0.6) return null;
  return { x0, y0, x1, y1 };
};

/** 与纸色相近的判定距离（每通道约 64 的宽松近邻） */
const PAPER_NEAR_DIST2 = 64 * 64 * 3;

/**
 * 显式选色时的铺纸区检测：照片拍摄的拓片/字帖页面，画面里除了纸还有深色
 * 背景布、灰阶卡、桌面——它们往往比字迹更接近用户选的「字色」，若不排除，
 * 颜色二分类会把整个背景算成墨迹，投影剖面糊成一团。
 *
 * 做法：统计与纸色相近（且比字色更近）的像素的 x/y 直方图，取 2%~98% 分位
 * 外接框作为铺纸区；纸色像素太少（<4%）说明这张图没有成片的纸，返回 null
 * 退回全图分析。
 */
const detectPaperRegion = (data, width, height, inkColor, paperColor) => {
  const pr = paperColor[0];
  const pg = paperColor[1];
  const pb = paperColor[2];
  const ir = inkColor[0];
  const ig = inkColor[1];
  const ib = inkColor[2];
  const xHist = new Uint32Array(width);
  const yHist = new Uint32Array(height);
  let count = 0;
  const total = width * height;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const i = (row + x) * 4;
      const dPaper =
        (data[i] - pr) * (data[i] - pr) +
        (data[i + 1] - pg) * (data[i + 1] - pg) +
        (data[i + 2] - pb) * (data[i + 2] - pb);
      if (dPaper > PAPER_NEAR_DIST2) continue;
      const dInk =
        (data[i] - ir) * (data[i] - ir) +
        (data[i + 1] - ig) * (data[i + 1] - ig) +
        (data[i + 2] - ib) * (data[i + 2] - ib);
      if (dInk < dPaper) continue;
      xHist[x] += 1;
      yHist[y] += 1;
      count += 1;
    }
  }
  if (count < total * 0.04) return null;
  const bound = (hist, n) => {
    const lower = count * 0.02;
    const upper = count * 0.98;
    let acc = 0;
    let a = 0;
    while (a < n - 1) {
      acc += hist[a];
      if (acc >= lower) break;
      a += 1;
    }
    acc = 0;
    let b = n - 1;
    while (b > a) {
      acc += hist[b];
      if (acc >= count - upper) break;
      b -= 1;
    }
    return [a, b + 1];
  };
  const [x0, x1] = bound(xHist, width);
  const [y0, y1] = bound(yHist, height);
  return { x0, y0, x1, y1 };
};

/**
 * 生成墨迹掩码：缩放 → 灰度 → Otsu 二值化 → 反色修正
 * 返回的 scale 是「分析图坐标 / 原图坐标」
 *
 * withFaint=false 时跳过格线掩码（faint 返回 null）：faint 只有「有格字帖」
 * 的 detectGridLines 用得上，而它的逐像素 7×7 邻域采样 + 排序是 buildInkMask
 * 里最贵的一段（1600px 图上百万像素 × 25 次采样）。免费布局与候选切线都只
 * 需要 ink，跳过可省掉这段主线程开销和一份 W×H 的缓冲。
 */
export const buildInkMask = (
  img,
  maxSize = MAX_ANALYSIS_SIZE,
  {
    withFaint = true,
    inkStyle = 'auto',
    ignoreRed = false,
    inkColor = null,
    paperColor = null,
  } = {},
) => {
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

  const gray = new Uint8Array(width * height);
  const histogram = new Uint32Array(256);
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    const value = (data[i] * 299 + data[i + 1] * 587 + data[i + 2] * 114) / 1000;
    const g = value | 0;
    gray[p] = g;
    histogram[g] += 1;
  }

  const fullThreshold = otsuThreshold(histogram, width * height);
  // 装裱边框检测：命中时只在浅色纸区内算阈值/墨迹、边框零化，避免深色装裱边
  // 骗过反色判据或被当成墨迹把图切碎。未命中时区域=全图，输出与原逻辑一致。
  const lightBorder = detectContentBorder(gray, width, height, fullThreshold);

  // 人工指定字色/纸色（选色器产物，[r,g,b] 数组）：按颜色距离二分类，
  // 不再依赖灰度 Otsu 与反色推断——黄绢底、茶色旧纸、灰卡纸都能正确处理
  const explicitColors =
    Array.isArray(inkColor) &&
    Array.isArray(paperColor) &&
    inkColor.length === 3 &&
    paperColor.length === 3;

  // 黑底帖检测：浅色底包暗色内容（如拓片截图四周带白纸）。
  // 只有确定用不上时才跳过（省一次全图扫描）：显式选色走纸色分位框、
  // 人工白底禁止反色、自动模式下已命中装裱边框——这三种情况都不看它。
  const needDarkBorder =
    inkStyle === 'dark' || (inkStyle === 'auto' && !explicitColors && !lightBorder);
  const darkBorder = needDarkBorder
    ? detectInvertedContentBorder(gray, width, height, fullThreshold)
    : null;

  // 选定内容分析区 + 是否反色（人工指定 inkStyle 时以此为准，不再自动猜）
  // 显式选色（inkColor/paperColor）优先级最高：按纸色像素的分位外接框裁出铺纸区，
  // 把照片的深色背景、灰阶卡这类「接近字色但不是字」的干扰整体排除
  let rx0;
  let ry0;
  let rx1;
  let ry1;
  let forceInvert;
  if (explicitColors) {
    const paperBox = detectPaperRegion(data, width, height, inkColor, paperColor);
    if (paperBox) {
      rx0 = paperBox.x0;
      ry0 = paperBox.y0;
      rx1 = paperBox.x1;
      ry1 = paperBox.y1;
    } else {
      rx0 = 0;
      ry0 = 0;
      rx1 = width;
      ry1 = height;
    }
    forceInvert = false;
  } else if (inkStyle === 'dark') {
    // 人工确认黑底白字：裁到暗色内容区（找不到就整幅按黑底处理）
    if (darkBorder) {
      rx0 = darkBorder.x0;
      ry0 = darkBorder.y0;
      rx1 = darkBorder.x1;
      ry1 = darkBorder.y1;
    } else {
      rx0 = 0;
      ry0 = 0;
      rx1 = width;
      ry1 = height;
    }
    forceInvert = true;
  } else if (inkStyle === 'light') {
    // 人工确认白底黑字：沿用装裱边框裁剪，但禁止反色
    if (lightBorder) {
      rx0 = lightBorder.x0;
      ry0 = lightBorder.y0;
      rx1 = lightBorder.x1;
      ry1 = lightBorder.y1;
    } else {
      rx0 = 0;
      ry0 = 0;
      rx1 = width;
      ry1 = height;
    }
    forceInvert = false;
  } else if (lightBorder) {
    rx0 = lightBorder.x0;
    ry0 = lightBorder.y0;
    rx1 = lightBorder.x1;
    ry1 = lightBorder.y1;
    forceInvert = null; // 交给后面的占比判据
  } else if (darkBorder) {
    // 自动：浅底包深芯（黑底帖外圈白纸），裁掉白纸圈并在暗区内反色
    rx0 = darkBorder.x0;
    ry0 = darkBorder.y0;
    rx1 = darkBorder.x1;
    ry1 = darkBorder.y1;
    forceInvert = true;
  } else {
    rx0 = 0;
    ry0 = 0;
    rx1 = width;
    ry1 = height;
    forceInvert = null;
  }
  const regionArea = (rx1 - rx0) * (ry1 - ry0);

  // 内容区阈值：命中边框时在纸区内重算 Otsu（排除圈外干扰），否则用全图阈值
  let threshold = fullThreshold;
  if (rx0 !== 0 || ry0 !== 0 || rx1 !== width || ry1 !== height) {
    const regionHist = new Uint32Array(256);
    for (let y = ry0; y < ry1; y += 1) {
      const row = y * width;
      for (let x = rx0; x < rx1; x += 1) regionHist[gray[row + x]] += 1;
    }
    threshold = otsuThreshold(regionHist, regionArea);
  }

  const ink = new Uint8Array(width * height);
  let inkCount = 0;
  if (explicitColors) {
    const [ir, ig, ib] = inkColor;
    const [pr, pg, pb] = paperColor;
    for (let y = ry0; y < ry1; y += 1) {
      const row = y * width;
      for (let x = rx0; x < rx1; x += 1) {
        const p = row + x;
        const i = p * 4;
        const dInk =
          (data[i] - ir) * (data[i] - ir) +
          (data[i + 1] - ig) * (data[i + 1] - ig) +
          (data[i + 2] - ib) * (data[i + 2] - ib);
        const dPaper =
          (data[i] - pr) * (data[i] - pr) +
          (data[i + 1] - pg) * (data[i + 1] - pg) +
          (data[i + 2] - pb) * (data[i + 2] - pb);
        // 0.9 偏向纸色：反锯齿过渡像素宁可归背景，避免字边缘晕圈
        if (dInk <= dPaper * 0.9) {
          ink[p] = 1;
          inkCount += 1;
        }
      }
    }
  } else {
    for (let y = ry0; y < ry1; y += 1) {
      const row = y * width;
      for (let x = rx0; x < rx1; x += 1) {
        const p = row + x;
        if (gray[p] <= threshold) {
          ink[p] = 1;
          inkCount += 1;
        }
      }
    }
  }

  // 白字黑底时反色：人工指定 inkStyle 时直接用其结论；
  // 自动模式下按内容区暗像素占比判断（排除边框面积干扰）；
  // 显式选色模式分类本身已含正负极性，不再反色
  const invert = explicitColors
    ? false
    : forceInvert !== null
      ? forceInvert
      : inkCount > regionArea * 0.6;
  if (invert) {
    for (let y = ry0; y < ry1; y += 1) {
      const row = y * width;
      for (let x = rx0; x < rx1; x += 1) ink[row + x] ^= 1;
    }
  }

  // 墨迹色彩一致性：多数书法字帖的墨是无彩色（黑/灰阶），朱砂印章、彩色茶渍
  // 这类「灰度恰好落进墨迹档」的彩色干扰，按色饱和度（max-min 通道差）自动剔除。
  // 墨本身带色时（朱丝栏、描红、彩拓）中位数会偏高，整个剔除不生效，避免误杀。
  // 只依赖色饱和度而非具体色相：淡墨（灰阶 120）与浓墨同属无彩色，不会被误杀。
  // 人工选色时不跑：用户既然指定了字色/纸色，就完全尊重他的分类结果。
  const chromaAt = (i) =>
    Math.max(data[i], data[i + 1], data[i + 2]) - Math.min(data[i], data[i + 1], data[i + 2]);
  let achromaticInk = false;
  if (!explicitColors) {
    // 抽样统计墨迹色度中位数（3px 网格抽样，兼顾代表性开销）
    const chromaSamples = [];
    for (let y = ry0; y < ry1; y += 3) {
      const row = y * width;
      for (let x = rx0; x < rx1; x += 3) {
        const p = row + x;
        if (ink[p]) chromaSamples.push(chromaAt(p * 4));
      }
    }
    if (chromaSamples.length >= 16) {
      chromaSamples.sort((a, b) => a - b);
      achromaticInk = chromaSamples[chromaSamples.length >> 1] < 35;
    }
  }
  if (achromaticInk) {
    for (let y = ry0; y < ry1; y += 1) {
      const row = y * width;
      for (let x = rx0; x < rx1; x += 1) {
        const p = row + x;
        if (ink[p] && chromaAt(p * 4) > 60) ink[p] = 0;
      }
    }
  }

  // 朱红印章过滤：红色像素（R 明显高于 G/B）不算墨迹。墨是黑/白底、或黑底白字
  // 反色后，朱红印章的灰度都可能落进墨迹档；开关打开时按色相剔除。
  // 阈值 24 容忍扫描偏色；黄绢底（R>G≈B）差值通常 <15，不受影响。
  let redMask = null;
  if (ignoreRed) {
    redMask = new Uint8Array(width * height);
    for (let y = ry0; y < ry1; y += 1) {
      const row = y * width;
      for (let x = rx0; x < rx1; x += 1) {
        const p = row + x;
        const i = p * 4;
        if (data[i] - Math.max(data[i + 1], data[i + 2]) > 24) {
          redMask[p] = 1;
          ink[p] = 0;
        }
      }
    }
  }

  // 格线掩码：比「局部背景」略暗、但不是墨迹的细结构。
  // 逐像素 7×7 邻域采样 + 排序是整条链路最贵的一步（1600px 图 0.4~1.2s），
  // 所以抽成独立函数：主线程只在需要时调，切分链路把它交给 Worker 算。
  const faint = withFaint
    ? buildFaintMask(
        gray,
        ink,
        width,
        height,
        threshold,
        { x0: rx0, y0: ry0, x1: rx1, y1: ry1 },
        redMask,
      )
    : null;

  // gray / region / redMask 供切分链路把 faint 计算搬进 Worker（transfer 零拷贝）；
  // 候选切线、测试等调用方仍然只取 ink / faint。
  const mask = {
    width,
    height,
    ink,
    faint,
    threshold,
    gray,
    region: { x0: rx0, y0: ry0, x1: rx1, y1: ry1 },
    redMask,
    scale: width / naturalWidth,
  };
  // 释放 canvas 的 backing store：分析图 1600px 长边时约 10MB，
  // 且 iOS 上这块显存/内存不会随函数返回立刻归还。
  canvas.width = 0;
  canvas.height = 0;
  return mask;
};

/**
 * 计算格线（faint）掩码：比局部背景略暗、但不是墨迹的细结构
 * （格线通常是浅褐/浅灰细线，Otsu 会把它归入背景，需单独提取）。
 *
 * 从 buildInkMask 里抽出来是为了能在 Worker 里跑——这段逐像素 7×7 邻域
 * 采样 + 排序是整条链路最贵的一步（1600px 图实测 0.4~1.2s），而它只依赖
 * gray / ink / threshold，不需要 canvas。
 *
 * @param {Uint8Array} gray 灰度图（分析图坐标）
 * @param {Uint8Array} ink 墨迹掩码
 * @param {number} width 图宽
 * @param {number} height 图高
 * @param {number} threshold 内容区 Otsu 阈值
 * @param {{x0:number,y0:number,x1:number,y1:number}} [region] 只在该矩形内计算
 * @param {Uint8Array|null} [skip] 额外跳过的像素（如朱红印章），不算 faint
 * @returns {Uint8Array} faint 掩码（全图尺寸，区域外为 0）
 */
export const buildFaintMask = (gray, ink, width, height, threshold, region, skip = null) => {
  const rx0 = region ? region.x0 : 0;
  const ry0 = region ? region.y0 : 0;
  const rx1 = region ? region.x1 : width;
  const ry1 = region ? region.y1 : height;
  const faint = new Uint8Array(width * height);
  const window = 7;
  for (let y = ry0; y < ry1; y += 1) {
    for (let x = rx0; x < rx1; x += 1) {
      const p = y * width + x;
      if (ink[p] || (skip && skip[p])) continue;
      // 局部背景：窗口内灰度中位数
      const values = [];
      for (let dy = -window; dy <= window; dy += 3) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -window; dx <= window; dx += 3) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          values.push(gray[yy * width + xx]);
        }
      }
      if (values.length === 0) continue;
      values.sort((a, b) => a - b);
      const background = values[Math.floor(values.length / 2)];
      const delta = background - gray[p];
      if (delta > 6 && gray[p] > threshold) faint[p] = 1;
    }
  }
  return faint;
};

/** 垂直投影：每一列有多少墨迹像素 */
export const projectColumns = (ink, width, height, y0 = 0, y1 = height) => {
  const sums = new Uint32Array(width);
  for (let y = y0; y < y1; y += 1) {
    const rowStart = y * width;
    for (let x = 0; x < width; x += 1) {
      if (ink[rowStart + x]) sums[x] += 1;
    }
  }
  return sums;
};

/** 水平投影：每一行有多少墨迹像素 */
export const projectRows = (ink, width, height, x0 = 0, x1 = width) => {
  const sums = new Uint32Array(height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * width;
    for (let x = x0; x < x1; x += 1) {
      if (ink[rowStart + x]) sums[y] += 1;
    }
  }
  return sums;
};

/**
 * 从投影数组里找出「有墨的连续段」
 * @param {Uint32Array} sums 投影值
 * @param {Object} options minInk 判定有墨的阈值；minGap 视为分隔的最小空白；minSize 段的最小长度
 */
/** 滑动平均，抑制投影里的单像素噪声 */
const smoothProfile = (sums, window = 3) => {
  if (window <= 1) return sums;
  const out = new Float32Array(sums.length);
  const half = Math.floor(window / 2);
  for (let i = 0; i < sums.length; i += 1) {
    let sum = 0;
    let count = 0;
    for (let j = i - half; j <= i + half; j += 1) {
      if (j >= 0 && j < sums.length) {
        sum += sums[j];
        count += 1;
      }
    }
    out[i] = sum / count;
  }
  return out;
};

/** 分位数：用 90 分位而非最大值作参考，避免个别超密列拉高阈值 */
const percentile = (values, ratio) => {
  if (!values.length) return 0;
  const sorted = Array.from(values).sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * ratio)));
  return sorted[index];
};

/**
 * 找回被 minSize 过滤掉的「极扁但极宽」的段（典型是「一」字）
 *
 * 「一」只有一横，高度可能只有 8~9px，远低于 minSize（约 H×1.5%）。
 * 但它的**墨迹横跨整个列宽**，这是它与噪点/残块最本质的区别。
 * 一维投影看不到宽度，只能在调用处补偿。
 */
const recoverFlatStrokes = (ink, W, colStart, colEnd, bands, minSize, minGap) => {
  const colWidth = colEnd - colStart;
  if (colWidth <= 0 || minSize <= 0) return bands;

  const height = ink.length / W;
  const prof = projectRows(ink, W, height, colStart, colEnd);
  const all = findBands(prof, { relInk: INK_RATIO, minGap, minSize: 1 });
  const dropped = all.filter((band) => band.end - band.start < minSize);
  if (dropped.length === 0) return bands;

  // 如果一列里有多个被过滤的小段，说明它们是规律性的装饰线/格线残留
  // （实测：带格线的字帖每列都有 3~5 个），而不是孤立的「一」字。
  // 真正独立的「一」在一列里最多出现 1 次。
  if (dropped.length > 1) return bands;

  const recovered = [];
  for (const band of dropped) {
    let minX = colEnd;
    let maxX = colStart;
    let inkCount = 0;
    for (let y = band.start; y < band.end; y += 1) {
      for (let x = colStart; x < colEnd; x += 1) {
        if (ink[y * W + x]) {
          inkCount += 1;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
        }
      }
    }
    if (inkCount === 0) continue;
    const inkWidth = maxX - minX + 1;
    // 墨迹横跨列宽 70% 以上才算「简单笔画字」（「一」几乎占满）
    if (inkWidth < colWidth * 0.7) continue;

    // 密度校验：真正的「一」是粗壮的一横，框内墨迹占比高；
    // 装饰线/分割线虽然也占满宽度，但细如发丝，密度极低（实测 0%）。
    const boxArea = (band.end - band.start) * (maxX - minX + 1);
    const density = boxArea > 0 ? inkCount / boxArea : 0;
    if (density < 0.25) continue;

    // 与相邻字带的间距校验：独立的「一」上下都有明显空白；
    // 而被拆分边界切出来的笔触残留会紧贴相邻字（间距 0~5px）。
    const neighbors = bands.filter((b) => b !== band);
    const gapAbove = neighbors
      .filter((b) => b.end <= band.start)
      .reduce((min, b) => Math.min(min, band.start - b.end), Infinity);
    const gapBelow = neighbors
      .filter((b) => b.start >= band.end)
      .reduce((min, b) => Math.min(min, b.start - band.end), Infinity);
    const nearestGap = Math.min(gapAbove, gapBelow);
    if (!Number.isFinite(nearestGap) || nearestGap < Math.max(4, minGap * 0.5)) continue;

    // 打标记：normalizeColumnCounts 裁剪时豁免这类「简单笔画字」
    recovered.push({ ...band, simpleStroke: true });
  }

  if (recovered.length === 0) return bands;
  return [...bands, ...recovered].sort((a, b) => a.start - b.start);
};

export const findBands = (sums, { relInk = INK_RATIO, minGap, minSize, smooth = 3 }) => {
  const profile = smoothProfile(sums, smooth);
  const reference = percentile(profile, INK_PERCENTILE);
  const minInk = Math.max(1.5, reference * relInk);

  const runs = [];
  let start = -1;

  for (let i = 0; i <= profile.length; i += 1) {
    const active = i < profile.length && profile[i] >= minInk;
    if (active && start < 0) start = i;
    if (!active && start >= 0) {
      runs.push([start, i]);
      start = -1;
    }
  }

  // 合并间距小于 minGap 的相邻段（同一字内部的笔画间隙）
  const merged = [];
  runs.forEach(([s, e]) => {
    const last = merged[merged.length - 1];
    if (last && s - last[1] < minGap) last[1] = e;
    else merged.push([s, e]);
  });

  return merged.filter(([s, e]) => e - s >= minSize).map(([s, e]) => ({ start: s, end: e }));
};

const median = (values) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * 用列投影的自相关估计「字距」（一个字占的宽度）
 * 搜索范围默认限制在图宽的 8%~40%，避免锁到笔画级或图案级的周期性。
 * 双联等宽间隔版式由 needsWidePitchSearch 判定后传入更大的上限。
 */
export const estimatePitch = (profile, minRatio = 0.08, maxRatio = 0.4) => {
  const n = profile.length;
  if (n < 8) return { pitch: 0, score: 0 };

  let mean = 0;
  for (let i = 0; i < n; i += 1) mean += profile[i];
  mean /= n;

  const centered = new Float32Array(n);
  let variance = 0;
  for (let i = 0; i < n; i += 1) {
    centered[i] = profile[i] - mean;
    variance += centered[i] * centered[i];
  }
  if (variance <= 0) return { pitch: 0, score: 0 };

  const lo = Math.max(4, Math.round(n * minRatio));
  const hi = Math.min(n - 2, Math.round(n * maxRatio));
  let bestLag = 0;
  let bestScore = -Infinity;

  for (let lag = lo; lag <= hi; lag += 1) {
    let sum = 0;
    for (let i = 0; i + lag < n; i += 1) sum += centered[i] * centered[i + lag];
    const score = sum / variance;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  return { pitch: bestLag, score: bestScore };
};

/**
 * 是否需要放宽字距搜索上限到 0.55W。
 *
 * 双联 / 条幅只有两列、列心距接近半幅图宽，真实列周期会落在 0.4W 之外；
 * 旧上限把真实周期排除后，自相关只能锁到笔画级短周期，splitBandsByPitch
 * 会把两条宽列各拆成 3 条窄列，整条链路失效。
 *
 * 但不能全局放宽：导入面板缩略图网格、界面截图这类重复图案会在 0.47W
 * 附近形成更强的伪周期，反而把多列并成一列。因此只在同时满足以下条件时放宽：
 *   1. 恰好两条列带；
 *   2. 每条都明显窄于整幅（<0.3W）——排除一条覆盖全宽的图案列带；
 *   3. 两条宽度接近（>=60%）——排除一侧是边框/题款的不对称版式；
 *   4. 列心距落在 (0.4W, 0.55W) ——正好是旧上限漏掉、放宽后能覆盖的区间。
 */
export const needsWidePitchSearch = (bands, W) => {
  if (!Array.isArray(bands) || bands.length !== 2 || !(W > 0)) return false;
  const [a, b] = bands;
  const widthA = a.end - a.start;
  const widthB = b.end - b.start;
  if (Math.max(widthA, widthB) > W * 0.3) return false;
  if (Math.min(widthA, widthB) < Math.max(widthA, widthB) * 0.6) return false;
  const centers = (b.start + b.end - (a.start + a.end)) / 2;
  return centers > W * 0.4 && centers < W * 0.55;
};

/**
 * 是否是「贴边细带」：拓片/照片边缘的浅色纸边、扫描边框在列投影上
 * 留下的极窄带，既不是笔画也不是一列字。
 *
 * 只认「又细又贴边」：宽度 < 5% 图宽，且起点或终点贴到图边缘 0.5% 内。
 * 真正的窄列（小字边款、题款）不会同时满足这两个条件——实测纸边
 * 8px / 541W，而最窄的真实字列也在百像素量级。
 *
 * @param {{start: number, end: number}} band 列带
 * @param {number} W 分析图宽
 */
export const isNegligibleEdgeBand = (band, W) => {
  if (!band || !(W > 0)) return false;
  const width = band.end - band.start;
  const margin = Math.max(2, W * 0.005);
  return width < W * 0.05 && (band.start <= margin || band.end >= W - margin);
};

/**
 * 合并「窄间隙」相邻列带：投影局部低谷把一列大字劈成左右两半。
 *
 * 大字内部（左右结构、长竖笔画之间）会形成一条贯穿全高的投影低谷，
 * 它并不是真正的列间空白：实测 527×1090 黑底「作我」拓片 x229~237 仅 8px，
 * 按 y 分桶该区域仍有数百个墨迹像素，只是每列投影值刚好跌破 findBands
 * 的相对阈值，而 minGap 只有 4px，于是被当成列分界。
 *
 * 只合并间隙 < 2% 图宽的相邻带：真实两列之间的空隙远大于字宽的 2%，
 * 不会被误并。返回新数组，不改动传入的列带对象。
 *
 * @param {Array<{start: number, end: number}>} bands 列带
 * @param {number} W 分析图宽
 */
export const mergeNarrowGaps = (bands, W) => {
  if (!Array.isArray(bands)) return [];
  const out = [];
  for (const band of bands) {
    const last = out[out.length - 1];
    if (last && band.start - last.end < W * 0.02) last.end = band.end;
    else out.push({ start: band.start, end: band.end });
  }
  return out;
};

/**
 * 是否是「单列大字特写」：整幅只写了一列、一两个铺满幅面的大字。
 *
 * 这类图（碑帖单字放大、公众号配图）列投影只有一条覆盖大半幅宽的带，
 * 带内笔画粗且间距规律，自相关会把笔画宽度当成列周期：实测 531×1080 的
 * 黑底「我則」拓片，带宽 420px、字高 462px，pitch 却锁到 42px，
 * splitBandsByPitch 把这一列拆成 10 列，splitTallGlyphs 再按 42px 行高
 * 把两个字等分成 132 个小方块。
 *
 * 判据只看几何，不用自相关得分阈值——整张界面截图的得分 0.213 与大字
 * 特写的 0.171 只差 0.042，阈值太窄；另一张 541×1082 拓片得分高达 0.468，
 * 更不可能靠得分区分。汉字近方：一条带若真挤了多列，宽度必然明显大于
 * 典型字高；单列大字则两者相当。实测「带宽/字高」：单列大字 0.91，
 * 整张界面截图 2.93。
 *
 * 拓片纸边还会留下贴边的假列带：541×1082 黑底拓片右侧 [533,541] 仅 8px，
 * 墨迹只在上半幅。若把这条也算一列，判据便不命中，主带仍会被 43px 的
 * 笔画级字距拆成 10 列 / 124 框。因此先剔除 isNegligibleEdgeBand 认定的细带，
 * 再要求恰好剩一条实质列带。
 *
 * 大字内部结构还会把一条列带劈成两半（见 mergeNarrowGaps）：527×1090 的
 * 「作我」拓片被 8px 投影低谷分成 [59,229] / [237,474]，合并后带宽 415px
 * 与字高 440px 相当。这类图的 pitch 会锁到约半个带宽（实测 211），
 * 「带宽 ≥ pitch×2.5」的保守条件也会误挡；由于 2%W 以内的间隙本身
 * 已排除真实两列，只在发生过合并时跳过该条件，未合并的图逻辑完全不变。
 *
 * @param {Array<{start: number, end: number}>} colBands 原始列带（未经字距拆分）
 * @param {Array<{start: number, end: number}>} rowBands 全局行带，估计典型字高
 * @param {number} W 分析图宽
 * @param {number} pitch 估计出的字距
 */
export const isSingleWideColumn = (colBands, rowBands, W, pitch) => {
  if (!Array.isArray(colBands) || !(pitch > 0)) return false;
  const substantial = colBands.filter((band) => !isNegligibleEdgeBand(band, W));
  const merged = mergeNarrowGaps(substantial, W);
  const didMerge = merged.length < substantial.length;
  if (merged.length !== 1) return false;
  const bandWidth = merged[0].end - merged[0].start;
  // 单列必须铺满大半幅宽；窄列本来就不会被误拆
  if (bandWidth < W * 0.5) return false;
  // 字距接近带宽时可能真是两列；但已合并窄间隙时不作此限制
  if (!didMerge && bandWidth < pitch * 2.5) return false;
  const typicalHeight = median(Array.isArray(rowBands) ? rowBands.map((b) => b.end - b.start) : []);
  // 带宽与字高相当 → 这一带只装得下一列字
  return typicalHeight > 0 && bandWidth <= typicalHeight * 1.5;
};

/**
 * 是否是「笔画级伪字距」：已有多条独立列带，却估出比最窄列带还小得多的字距。
 *
 * isSingleWideColumn 只认「剔除细带、合并窄间隙后恰好剩一条实质列带」，覆盖不到
 * 多列版式。实测 523×1068 黑底「翁同龢書」拓片，右侧一列 4 个大字、左侧还有两枚
 * 方形印章，列投影给出 [79,210]（印章列，宽 131）与 [327,463]（正文列，宽 136）。
 * needsWidePitchSearch 把「两条窄带、列心距 0.479W」误判成双联、放宽搜索上限，
 * estimatePitch 却锁到 pitch=42（score 0.397）——只有列宽的 1/3，其实是笔画宽。
 * splitBandsByPitch 于是把两条带各拆 3 列，再按 42px 行高切成 53 个 47×46 小框。
 *
 * 判据只看几何：列间距不可能比任何一条真实列带还窄。先剔除宽度 < 5% 图宽的
 * 极细伪带（拓片纸边、扫描边框），再要求至少剩两条实质列带且
 * pitch < 0.6 × 最窄实质列带宽，才把字距视为笔画级。
 * 只有一条宽列带时必须放行：整张界面截图 [0,739] / pitch 59 与 dense-grid 里
 * 粘连的多列，都真的需要按字距拆列（全局把 pitch 置 0 会破坏这两套 golden 夹具）。
 *
 * @param {Array<{start: number, end: number}>} colBands 原始列带（未经字距拆分）
 * @param {number} W 分析图宽
 * @param {number} pitch 估计出的字距
 */
export const isStrokeLevelPitch = (colBands, W, pitch) => {
  if (!Array.isArray(colBands) || !(W > 0) || !(pitch > 0)) return false;
  const substantial = colBands.filter((band) => band.end - band.start >= W * 0.05);
  if (substantial.length < 2) return false;
  const narrowest = Math.min(...substantial.map((band) => band.end - band.start));
  return pitch < narrowest * 0.6;
};

/**
 * 取单个字带在垂直方向上的真实水平范围
 *
 * 同一列里字的宽度常常不一样（实测列宽 65px，而字最宽可达 83px），
 * 若直接用列宽当字框宽度，稍宽的字左右会被裁掉。
 * 这里沿着这一行扫描墨迹，把左右边界扩到字的真实边缘。
 *
 * 书法字本身有大小差异，字框宽度不必一致、允许相邻框重叠：因此左右各自
 * 独立限额，上限取「到相邻列带边界的距离」（列间空隙）与列宽比例的较小者，
 * 允许伸满列间空隙但不跨进邻列。旧版用「到最近墨迹的距离 ×45%」会在本字
 * 笔画穿过列边界时把限额锁死 2px（最近墨迹就是笔画自己），裁掉长捺/撇尖。
 *
 * @param {Uint8Array} ink 墨迹掩码
 * @param {number} width 图宽
 * @param {number} y0 字带上边界
 * @param {number} y1 字带下边界
 * @param {number} colStart 列左边界
 * @param {number} colEnd 列右边界
 * @param {number} maxOverflow 允许向两侧扩展的最大比例（相对列宽）
 * @param {number} gapLeft 到左侧相邻列带边界的距离（无邻居为 Infinity）
 * @param {number} gapRight 到右侧相邻列带边界的距离（默认同 gapLeft）
 */
export const measureGlyphHorizontally = (
  ink,
  width,
  y0,
  y1,
  colStart,
  colEnd,
  maxOverflow = 0.6,
  gapLeft = Infinity,
  gapRight = gapLeft,
) => {
  const columnWidth = colEnd - colStart;
  // 左右独立限额：各自不超过「到相邻列带边界的距离」与「列宽比例」的较小者。
  // 允许伸满列间空隙（字框可重叠、宽度不必一致），但不跨进邻列；无邻居时按列宽比例。
  const byRatio = Math.max(2, Math.round(columnWidth * maxOverflow));
  const limitLeft = Math.max(2, Math.min(byRatio, Number.isFinite(gapLeft) ? gapLeft : byRatio));
  const limitRight = Math.max(2, Math.min(byRatio, Number.isFinite(gapRight) ? gapRight : byRatio));

  const hasInkAt = (x) => {
    for (let y = y0; y < y1; y += 1) {
      if (ink[y * width + x]) return true;
    }
    return false;
  };

  // 允许穿过少量空白（笔画边缘抗锯齿会造成 1~3px 的浅色断点）
  const TOLERANCE = 3;

  let left = colStart;
  let extendLeft = 0;
  let gap = 0;
  for (let x = colStart - 1; x >= Math.max(0, colStart - limitLeft); x -= 1) {
    if (hasInkAt(x)) {
      left = x;
      extendLeft = colStart - x;
      gap = 0;
    } else if (++gap > TOLERANCE) {
      break;
    }
  }

  let right = colEnd;
  let extendRight = 0;
  gap = 0;
  for (let x = colEnd; x < Math.min(width, colEnd + limitRight); x += 1) {
    if (hasInkAt(x)) {
      right = x + 1;
      extendRight = x + 1 - colEnd;
      gap = 0;
    } else if (++gap > TOLERANCE) {
      break;
    }
  }

  return { left, right, extendLeft, extendRight };
};

/**
 * 取单个字带垂直方向的真实上下范围
 *
 * 与水平方向同理：切分只保证「大概在一个字的高度内」，
 * 但笔画可能上下探出（如长竖、末笔下沉），直接用字带边界会裁掉。
 * 这里在字的水平范围内向上/下扫描墨迹，扩到真实边缘。
 */
export const measureGlyphVertically = (
  ink,
  width,
  height,
  x0,
  x1,
  y0,
  y1,
  maxOverflow = 0.6,
  gapUp = Infinity,
  gapDown = Infinity,
) => {
  const bandHeight = y1 - y0;
  const byRatio = bandHeight * maxOverflow;
  // 上下各自限额：上方受 gapUp 约束，下方受 gapDown 约束
  const limitUp = Math.max(
    2,
    Math.round(Math.min(byRatio, Number.isFinite(gapUp) ? gapUp * 0.45 : Infinity)),
  );
  const limitDown = Math.max(
    2,
    Math.round(Math.min(byRatio, Number.isFinite(gapDown) ? gapDown * 0.45 : Infinity)),
  );

  const hasInkAt = (y) => {
    const base = y * width;
    for (let x = x0; x < x1; x += 1) {
      if (ink[base + x]) return true;
    }
    return false;
  };

  const TOLERANCE = 3;

  let top = y0;
  let extendUp = 0;
  let gap = 0;
  for (let y = y0 - 1; y >= Math.max(0, y0 - limitUp); y -= 1) {
    if (hasInkAt(y)) {
      top = y;
      extendUp = y0 - y;
      gap = 0;
    } else if (++gap > TOLERANCE) {
      break;
    }
  }

  let bottom = y1;
  let extendDown = 0;
  gap = 0;
  for (let y = y1; y < Math.min(height, y1 + limitDown); y += 1) {
    if (hasInkAt(y)) {
      bottom = y + 1;
      extendDown = y + 1 - y1;
      gap = 0;
    } else if (++gap > TOLERANCE) {
      break;
    }
  }

  return { top, bottom, extendUp, extendDown };
};

/**
 * 按阅读顺序排序
 *
 * 竖排：先分列（从右到左），列内从上到下
 * 横排：先分行（从上到下），行内从左到右
 *
 * 注意不能「先按 y 分组再按 x 排」——那会变成逐行横向走，与竖排阅读习惯相反。
 */
const sortByReadingOrder = (boxes, layout, cellSize) => {
  const step = Math.max(1, cellSize || 1);
  if (layout === 'vertical') {
    boxes.sort((a, b) => {
      // 竖排从右往左读：x 大的列在前
      const colDiff = Math.round((b.x - a.x) / (step * 0.5));
      if (colDiff !== 0) return colDiff;
      return a.y - b.y; // 同列内从上到下
    });
  } else {
    boxes.sort((a, b) => {
      const rowDiff = Math.round((a.y - b.y) / (step * 0.5));
      if (rowDiff !== 0) return rowDiff;
      return a.x - b.x;
    });
  }
};

/**
 * 墨迹外接框：按投影分位裁剪，忽略边缘阴影/杂质
 * （直接用极值会被照片边缘的暗边污染，导致整张网格偏移）
 */
const inkBounds = (ink, width, height, ratio = 0.02) => {
  const colSums = new Uint32Array(width);
  const rowSums = new Uint32Array(height);
  let maxCol = 0;
  let maxRow = 0;

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * width;
    let rowSum = 0;
    for (let x = 0; x < width; x += 1) {
      if (ink[rowStart + x]) {
        colSums[x] += 1;
        rowSum += 1;
      }
    }
    rowSums[y] = rowSum;
    if (rowSum > maxRow) maxRow = rowSum;
  }
  for (let x = 0; x < width; x += 1) if (colSums[x] > maxCol) maxCol = colSums[x];
  if (maxCol === 0 || maxRow === 0) return null;

  const colThreshold = Math.max(1, maxCol * ratio);
  const rowThreshold = Math.max(1, maxRow * ratio);

  let minX = -1;
  let maxX = -1;
  let minY = -1;
  let maxY = -1;
  for (let x = 0; x < width; x += 1) {
    if (colSums[x] >= colThreshold) {
      if (minX < 0) minX = x;
      maxX = x;
    }
  }
  for (let y = 0; y < height; y += 1) {
    if (rowSums[y] >= rowThreshold) {
      if (minY < 0) minY = y;
      maxY = y;
    }
  }
  if (minX < 0 || minY < 0) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
};

/**
 * 在给定格子内按真实墨迹重新定位并居中
 * 网格只负责「大概在哪」，这个函数负责「字到底在哪、多大」
 */
const refineToGlyph = (ink, width, height, box, shrinkRatio = 0.08, marginRatio = 0.14) => {
  const insetX = box.width * shrinkRatio;
  const insetY = box.height * shrinkRatio;
  const x0 = Math.max(0, Math.round(box.x + insetX));
  const x1 = Math.min(width, Math.round(box.x + box.width - insetX));
  const y0 = Math.max(0, Math.round(box.y + insetY));
  const y1 = Math.min(height, Math.round(box.y + box.height - insetY));

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let inkCount = 0;

  for (let y = y0; y < y1; y += 1) {
    const rowStart = y * width;
    for (let x = x0; x < x1; x += 1) {
      if (ink[rowStart + x]) {
        inkCount += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  const area = Math.max(1, (x1 - x0) * (y1 - y0));
  if (inkCount / area < 0.02 || maxX < 0) return null;

  const glyphWidth = maxX - minX + 1;
  const glyphHeight = maxY - minY + 1;
  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const size = Math.max(glyphWidth, glyphHeight) * (1 + marginRatio * 2);

  // 不超过格子本身，避免压到邻格
  const finalWidth = Math.min(box.width, size);
  const finalHeight = Math.min(box.height, size);

  return {
    x: Math.min(Math.max(centerX - finalWidth / 2, box.x), box.x + box.width - finalWidth),
    y: Math.min(Math.max(centerY - finalHeight / 2, box.y), box.y + box.height - finalHeight),
    width: finalWidth,
    height: finalHeight,
  };
};

/** 区域内的墨迹占比 */
const inkCoverage = (ink, width, x0, y0, w, h) => {
  const x1 = Math.min(width, Math.round(x0 + w));
  const y1 = Math.round(y0 + h);
  let inkCount = 0;
  let total = 0;
  for (let y = Math.max(0, Math.round(y0)); y < y1; y += 1) {
    const rowStart = y * width;
    for (let x = Math.max(0, Math.round(x0)); x < x1; x += 1) {
      total += 1;
      if (ink[rowStart + x]) inkCount += 1;
    }
  }
  return total > 0 ? inkCount / total : 0;
};

/**
 * 用字距拆分过宽的带：宽度明显大于一个字距，说明这里有多个列/字粘在一起
 */
const splitBandsByPitch = (bands, pitch, factor = 1.6) => {
  if (!pitch || pitch <= 0) return bands;
  const result = [];
  bands.forEach((band) => {
    const size = band.end - band.start;
    const parts = Math.round(size / pitch);
    if (parts > 1 && size > pitch * factor) {
      const step = size / parts;
      for (let i = 0; i < parts; i += 1) {
        result.push({
          start: Math.round(band.start + i * step),
          end: Math.round(band.start + (i + 1) * step),
        });
      }
    } else {
      result.push(band);
    }
  });
  return result;
};

/**
 * 按字距拟合规则网格（用于字距过密、投影切不干净的字帖）
 * 汉字接近方形，所以用列方向估出的字距同时作为行距
 */
export const buildGridBoxes = (ink, width, height, pitch, layout = 'vertical') => {
  const bounds = inkBounds(ink, width, height);
  if (!bounds || pitch <= 0) return [];

  const columns = Math.max(1, Math.round(bounds.width / pitch));
  const rows = Math.max(1, Math.round(bounds.height / pitch));
  const cellWidth = bounds.width / columns;
  const cellHeight = bounds.height / rows;

  const boxes = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < columns; c += 1) {
      const cell = {
        x: bounds.x + c * cellWidth,
        y: bounds.y + r * cellHeight,
        width: cellWidth,
        height: cellHeight,
      };
      // 先粗判是否有墨，再按真实墨迹居中
      if (inkCoverage(ink, width, cell.x, cell.y, cell.width, cell.height) < 0.02) continue;
      const refined = refineToGlyph(ink, width, height, cell);
      if (refined) boxes.push(refined);
    }
  }

  // 阅读顺序：竖排从右往左、横排从左往右
  sortByReadingOrder(boxes, layout, cellWidth);

  return boxes;
};

/**
 * 列内字数归一：按众数裁掉多出来的框
 * 字帖的每列字数通常一致（末列可能少），个别列多出来的通常是贴边残块或非文字
 */
const normalizeColumnCounts = (boxes, columnRanges, layout) => {
  if (boxes.length < 4 || !columnRanges.length) return boxes;

  const groups = columnRanges.map(() => []);
  boxes.forEach((box) => {
    const center = layout === 'vertical' ? box.x + box.width / 2 : box.y + box.height / 2;
    let bestIndex = -1;
    let bestDistance = Infinity;
    columnRanges.forEach((range, index) => {
      const rangeCenter = (range.start + range.end) / 2;
      const distance = Math.abs(center - rangeCenter);
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    });
    if (bestIndex >= 0) groups[bestIndex].push(box);
  });

  const counts = groups.map((group) => group.length).filter((count) => count > 0);
  if (counts.length < 3) return boxes;

  // 众数（出现次数最多的字数）；并列则不动
  const tally = new Map();
  counts.forEach((count) => tally.set(count, (tally.get(count) || 0) + 1));
  let mode = 0;
  let modeHits = 0;
  let tie = false;
  tally.forEach((hits, count) => {
    if (hits > modeHits) {
      mode = count;
      modeHits = hits;
      tie = false;
    } else if (hits === modeHits) {
      tie = true;
    }
  });
  if (tie || mode <= 0) return boxes;

  // 只裁掉「贴边且偏小」的多余块（被页面边缘截断的残块）。
  // 注意：不能只按尺寸判断——同一页里笔画简单的字本来就可能偏小（实测 112 vs 233 都正常）。
  const allSizes = [];
  groups.forEach((group) => {
    group.forEach((box) => {
      allSizes.push(layout === 'vertical' ? box.height : box.width);
    });
  });
  if (allSizes.length === 0) return boxes;
  const sortedSizes = [...allSizes].sort((a, b) => a - b);
  const typicalSize = sortedSizes[Math.floor(sortedSizes.length / 2)];
  // 极小（< 中位 30%）几乎必然是残块；60% 以下则需同时贴边才算
  const tinyLimit = typicalSize * 0.3;
  const edgeLimit = typicalSize * 0.6;

  const kept = [];
  groups.forEach((group) => {
    if (group.length <= mode) {
      kept.push(...group);
      return;
    }

    const sorted = [...group].sort((a, b) => (layout === 'vertical' ? a.y - b.y : a.x - b.x));
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const sizeOf = (box) => (layout === 'vertical' ? box.height : box.width);
    // 极小的一律视为残块（可能在中间）；稍小但贴边的也视为残块
    // 带 simpleStroke 标记的是「一」这类简单笔画字，不应作为残块裁剪
    const tiny = sorted.filter((box) => sizeOf(box) < tinyLimit && !box.simpleStroke);
    const edgeCandidates = [first, last].filter(
      (box) => sizeOf(box) < edgeLimit && !tiny.includes(box),
    );
    const candidates = [...tiny, ...edgeCandidates];

    const excess = group.length - mode;
    if (candidates.length > 0) {
      const drop = new Set(candidates.slice(0, excess));
      sorted.forEach((box) => {
        if (!drop.has(box)) kept.push(box);
      });
    } else {
      // 没有贴边残块的多字列：保留原样（例如一列本来就比别人多一个字）
      kept.push(...sorted);
    }
  });

  return kept.length > 0 ? kept : boxes;
};

/**
 * 合并「同一字被切开的部件」
 *
 * 无格自由书写时，左右结构的字（如「氵」+主体）中间会有明显空隙，
 * 投影会把它们切成两块。判据是空隙宽度相对相邻块平均宽度的比例：
 * 实测同一字的部件间隙约 0.14~0.15，独立字之间 >=0.34，取 0.25 作分界。
 *
 * 补充判据（仅竖排、已知列宽时生效）：
 * 上半是「一横」、下半是主体（如「石」「百」「夏」）的字，横与主体之间
 * 只有细撇相连，投影会把它判成字间空白，形成「极扁块 + 主体块」。
 * 原判据的间隙上限按「两块平均高度」算，扁块把基准拉低，导致合并不了
 * （实测：扁块 34、主体 97、间隙 36，上限仅 16.4）。
 * 因此改用列宽作基准，但必须同时满足「合并后总高仍不超过一个字高」，
 * 否则会把上一个字与下一个字的起笔横误并成一个字。
 */
export const mergeSplitGlyphs = (bands, threshold = 0.25, referenceSize = 0) => {
  if (bands.length < 2) return bands;
  const merged = [{ ...bands[0] }];

  for (let i = 1; i < bands.length; i += 1) {
    const previous = merged[merged.length - 1];
    const current = bands[i];
    const gap = current.start - previous.end;
    const previousSize = previous.end - previous.start;
    const currentSize = current.end - current.start;
    const averageSize = (previousSize + currentSize) / 2;

    // 只有「至少一块明显小于正常字」时才可能是一个字被切开
    const smaller = Math.min(previousSize, currentSize);
    const normalSize = referenceSize > 0 ? referenceSize : averageSize;
    const looksLikeFragment = smaller < normalSize * 0.75;

    const defaultMerge = looksLikeFragment && averageSize > 0 && gap < averageSize * threshold;

    // 原判据合不了、且列宽已知时，只 rescue「扁部件 + 主体」这一种情形。
    // 四重限制：非简单笔画字 / 至少一块明显偏扁 / 间隙小于列宽 25% /
    // 合并后总高不超过列宽 1.3 倍。任何一条不满足都保持原样，避免误合并。
    let flatFragmentMerge = false;
    if (!defaultMerge && referenceSize > 0 && !previous.simpleStroke && !current.simpleStroke) {
      const totalHeight = current.end - previous.start;
      flatFragmentMerge =
        smaller < referenceSize * 0.45 &&
        gap >= 0 &&
        gap < referenceSize * threshold &&
        totalHeight <= referenceSize * 1.3;
    }

    if (defaultMerge || flatFragmentMerge) {
      previous.end = current.end;
    } else {
      merged.push({ ...current });
    }
  }

  return merged;
};

/**
 * 让等分切点落在真实空白上（空白引导切分）
 *
 * 行草里一个字经常明显高于列宽，例如 4 列条幅里 y174-273 的「雲」高 99px、
 * 列宽只有 45px：按列宽二等分会把雨字头和下半切成两框，切分线正好穿过笔画，
 * 结果两框垂直重叠 5~6px、交界处墨迹连续。真正的字间空白往往在别处
 * （另两条三等分带的空白在 y642-650 与 y1144-1153，离等分切点几十像素）。
 *
 * 因此等分只决定「切几刀」，每个切点单独校验：
 *   1. 切点本来就足够空 → 保留，不动本来正确的切分；
 *   2. 切点穿过笔画 → 吸附到附近最长的连续空白段；
 *   3. 附近没有空白段 → 撤销这一刀，整条带留作一个字。
 * 三等分带里若只有一刀该撤销，就自然变成两框，正好对应「独立字 + 一个高字」。
 *
 * 护栏（SPLIT_GUIDE_*）不可省：不加护栏时，红底对联里 5 个字的长带会被并成
 * 746px 巨框，整张界面截图的退化检测也会少切框。只对短、稀疏、二/三等分的带启用，
 * 其余版式一律走原来的机械等分。
 *
 * @param {{start: number, end: number}} band 待拆的高字带
 * @param {number} referenceSize 列宽
 * @param {number[]} idealCuts 机械等分得到的切点
 * @param {number} step 等分步长
 * @param {number} parts 等分份数
 * @param {{ink: Uint8Array, width: number, x0: number, x1: number}|null} guide 墨迹掩码与列范围
 * @returns {number[]|null} 调整后的切点；null 表示护栏未命中，调用方应按原逻辑等分
 */
export const blankGuidedCuts = (band, referenceSize, idealCuts, step, parts, guide) => {
  const size = band.end - band.start;
  if (!guide || parts > SPLIT_GUIDE_MAX_PARTS || size > referenceSize * SPLIT_GUIDE_MAX_BAND_RATIO)
    return null;

  const { ink, width, x0, x1 } = guide;
  const columnWidth = Math.max(1, x1 - x0);
  const profile = new Uint32Array(size);
  let total = 0;
  for (let i = 0; i < size; i += 1) {
    const row = (band.start + i) * width;
    let value = 0;
    for (let x = x0; x < x1; x += 1) value += ink[row + x];
    profile[i] = value;
    total += value;
  }
  // 墨迹过密时（格线、实心块、界面截图）行投影的低谷不代表字间空白
  if (total / (size * columnWidth) > SPLIT_GUIDE_MAX_DENSITY) return null;

  const blankLimit = columnWidth * SPLIT_GUIDE_BLANK_RATIO;
  const edge = referenceSize * SPLIT_GUIDE_EDGE_RATIO;
  // 连续空白段的中点不能贴着带两端：起笔上下的空白不是字间空白
  const runs = [];
  let runStart = -1;
  for (let i = 0; i <= size; i += 1) {
    const blank = i < size && profile[i] <= blankLimit;
    if (blank && runStart < 0) runStart = i;
    if (!blank && runStart >= 0) {
      if (i - runStart >= SPLIT_GUIDE_MIN_BLANK_RUN) {
        const mid = band.start + (runStart + i - 1) / 2;
        if (mid - band.start >= edge && band.end - mid >= edge) {
          runs.push({ mid: Math.round(mid), len: i - runStart });
        }
      }
      runStart = -1;
    }
  }

  // 切点附近的平均行密度：单看切点那一行会被抗锯齿的 1px 断点骗过
  const densityAt = (cut) => {
    let sum = 0;
    let count = 0;
    for (let k = -SPLIT_GUIDE_DENSITY_WINDOW; k <= SPLIT_GUIDE_DENSITY_WINDOW; k += 1) {
      const i = cut - band.start + k;
      if (i >= 0 && i < size) {
        sum += profile[i];
        count += 1;
      }
    }
    return count ? sum / count / columnWidth : 1;
  };

  const radius = step * SPLIT_GUIDE_SNAP_RATIO;
  const cuts = [];
  idealCuts.forEach((cut) => {
    if (densityAt(cut) <= SPLIT_GUIDE_CUT_DENSITY) {
      cuts.push(cut);
      return;
    }
    // 同长时取离原切点更近的那个空白段
    const near = runs
      .filter((run) => Math.abs(run.mid - cut) <= radius)
      .sort((a, b) => b.len - a.len || Math.abs(a.mid - cut) - Math.abs(b.mid - cut))[0];
    if (near) cuts.push(near.mid);
    // 附近没有空白段：这一刀撤销（不 push）
  });

  return [...new Set(cuts)]
    .filter((cut) => cut > band.start + 2 && cut < band.end - 2)
    .sort((a, b) => a - b);
};

/**
 * 超长字带按本列行投影重切（竖排专用，v12）。
 *
 * 只在带高 ≥4×列宽、等分份数 ≥4 时启用：用更小的 minGap 在本列行投影里
 * 重新找字带，让 3~10px 的字间空白也能分开；找不到可信字带就返回 null，
 * 由调用方回退到原来的空白引导切分 / 机械等分，行为逐字节不变。
 *
 * @param {{start:number,end:number}} band 超长字带
 * @param {number} referenceSize 列宽
 * @param {{ink:Uint8Array,width:number,x0:number,x1:number}} guide 墨迹掩码与列范围
 * @param {number} parts 原逻辑会把它等分成的份数
 * @returns {{start:number,end:number}[]|null} 重切出的字带；null 表示回退
 */
const rebandLongGlyphBand = (band, referenceSize, guide, parts) => {
  const { ink, width, x0, x1 } = guide;
  const size = band.end - band.start;
  if (size < referenceSize * REBAND_MIN_BAND_RATIO) return null;

  const profile = new Uint32Array(size);
  for (let i = 0; i < size; i += 1) {
    const row = (band.start + i) * width;
    let value = 0;
    for (let x = x0; x < x1; x += 1) value += ink[row + x];
    profile[i] = value;
  }
  const sub = findBands(profile, {
    relInk: INK_RATIO,
    minGap: Math.max(2, Math.round(referenceSize * REBAND_GAP_RATIO)),
    minSize: Math.max(2, Math.round(referenceSize * REBAND_SIZE_RATIO)),
  });
  // 界面截图 / 格线字帖里，小 minGap 会把一条长带切成大量碎块，或把
  // 20 等分塌成 3 带；要求子带数接近原等分数、带高接近一个正常字。
  if (sub.length < Math.max(3, parts - 1) || sub.length > parts + 1) return null;
  const heights = sub.map((item) => item.end - item.start);
  if (
    heights.some(
      (h) =>
        h < referenceSize * REBAND_HEIGHT_MIN_RATIO || h > referenceSize * REBAND_HEIGHT_MAX_RATIO,
    )
  )
    return null;
  return sub.map((item) => ({
    start: item.start + band.start,
    end: item.end + band.start,
  }));
};

/**
 * 拆分过高的字块（竖排专用）
 *
 * 竖排时一个字的高度应接近列宽（实测比值 0.7~1.1）。
 * 若某块明显高于列宽（如 1.44 倍），说明上下两个字粘连，
 * 应按列宽等分拆开。
 *
 * 传入 guide（墨迹掩码 + 列范围）时启用空白引导切分，把机械等分的切点
 * 挪到真实空白上；不传 guide 或护栏未命中时行为与旧版完全一致。
 */
// 正常汉字的高度可以略大于宽度（实测上限约 1.44），
// 而两字粘连通常在 2.0 以上，因此阈值取 1.7
export const splitTallGlyphs = (bands, referenceSize, maxRatio = 1.7, guide = null) => {
  if (bands.length === 0 || referenceSize <= 0) return bands;

  const result = [];
  bands.forEach((band) => {
    const size = band.end - band.start;
    const limit = referenceSize * maxRatio;
    if (size <= limit) {
      result.push(band);
      return;
    }
    const parts = Math.max(2, Math.round(size / referenceSize));
    const step = size / parts;
    const ideal = [];
    for (let i = 1; i < parts; i += 1) ideal.push(Math.round(band.start + i * step));
    // v12：超长带先按本列真实字距重切；找不到可信字带则完全回退原逻辑
    const rebanded =
      parts >= 4 && guide ? rebandLongGlyphBand(band, referenceSize, guide, parts) : null;
    if (rebanded) {
      result.push(...rebanded);
      return;
    }
    const cuts = guide ? blankGuidedCuts(band, referenceSize, ideal, step, parts, guide) : null;

    if (!cuts) {
      for (let i = 0; i < parts; i += 1) {
        result.push({
          start: Math.round(band.start + i * step),
          end: Math.round(band.start + (i + 1) * step),
        });
      }
      return;
    }
    const points = [band.start, ...cuts, band.end];
    for (let i = 0; i < points.length - 1; i += 1) {
      result.push({ start: points[i], end: points[i + 1] });
    }
  });
  return result;
};

/**
 * 碎片归并：把明显偏小的块合并到相邻块（比关键词合并更稳健）
 *
 * 竖排时一个字的高度应接近列宽，若某块高度远小于列宽，
 * 说明它是被笔画间隙切开的部件，应与相邻块合并。
 */
export const absorbFragments = (bands, referenceSize, tolerance = 0.7) => {
  if (bands.length < 2 || referenceSize <= 0) return bands;

  const sizes = bands.map((band) => band.end - band.start);
  const sorted = [...sizes].sort((a, b) => a - b);
  const typical = sorted[Math.floor(sorted.length / 2)];
  const threshold = Math.min(referenceSize, typical) * tolerance;

  const merged = bands.map((band) => ({ ...band }));
  // 从小块开始，向相邻较小间隔的一侧合并
  let index = 0;
  while (index < merged.length && merged.length > 1) {
    const band = merged[index];
    const size = band.end - band.start;
    if (size >= threshold || merged.length === 1) {
      index += 1;
      continue;
    }
    const prev = merged[index - 1];
    const next = merged[index + 1];
    const gapPrev = prev ? band.start - prev.end : Infinity;
    const gapNext = next ? next.start - band.end : Infinity;

    if (gapPrev <= gapNext && prev) {
      prev.end = band.end;
      merged.splice(index, 1);
      index = Math.max(0, index - 1);
    } else if (next) {
      next.start = band.start;
      merged.splice(index, 1);
    } else {
      index += 1;
    }
  }
  return merged;
};

/**
 * 检测格线（列格 / 行格 / 全格）
 *
 * 思路：格线是「比局部背景略暗的细线」，先得到 faint 掩码，
 * 再做投影找强峰，最后从峰里提取最长等差序列（格距应高度一致）。
 */
export const detectGridLines = (faint, ink, width, height) => {
  const colRatio = new Uint32Array(width);
  const rowRatio = new Uint32Array(height);

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * width;
    let rowCount = 0;
    for (let x = 0; x < width; x += 1) {
      if (faint[rowStart + x]) {
        colRatio[x] += 1;
        rowCount += 1;
      }
    }
    rowRatio[y] = rowCount;
  }

  const pickPeaks = (counts, total) => {
    const ratios = new Float32Array(counts.length);
    let max = 0;
    for (let i = 0; i < counts.length; i += 1) {
      ratios[i] = counts[i] / total;
      if (ratios[i] > max) max = ratios[i];
    }
    if (max <= 0) return [];
    const threshold = Math.max(max * 0.25, 0.12);
    const peaks = [];
    let index = 0;
    while (index < ratios.length) {
      if (ratios[index] < threshold) {
        index += 1;
        continue;
      }
      let end = index;
      let best = index;
      while (end < ratios.length && ratios[end] >= threshold) {
        if (ratios[end] > ratios[best]) best = end;
        end += 1;
      }
      peaks.push(best);
      index = end + 10;
    }
    return peaks;
  };

  // 从候选线中找最长等差序列
  const longestArithmetic = (peaks, minStep) => {
    if (peaks.length < 3) return null;
    let best = null;
    for (let i = 0; i < peaks.length; i += 1) {
      for (let j = i + 1; j < peaks.length; j += 1) {
        const step = peaks[j] - peaks[i];
        if (step < minStep) continue;
        const sequence = [peaks[i], peaks[j]];
        const tolerance = Math.max(4, step * 0.06);
        let expected = peaks[j] + step;
        for (let k = j + 1; k < peaks.length; k += 1) {
          if (Math.abs(peaks[k] - expected) <= tolerance) {
            sequence.push(peaks[k]);
            expected = peaks[k] + step;
          }
        }
        if (!best || sequence.length > best.sequence.length) {
          best = { sequence, step };
        }
      }
    }
    return best && best.sequence.length >= 3 ? best : null;
  };

  const vertical = longestArithmetic(pickPeaks(colRatio, height), Math.round(width * 0.06));
  // 行格间距应与列格同量级：已有列格时用它的一半做下限。旧代码按「图高 6%」，
  // 竖长字帖（762×1280）的真实行距 57px = 4.5% 图高会被整个挡掉，只锁到隔行线
  // 113px，一格塞两个字（yi-grid 的已知缺陷）。没有列格时退回短边 6%。
  const rowMinStep = vertical
    ? Math.max(3, Math.round(vertical.step * 0.5))
    : Math.max(3, Math.round(Math.min(width, height) * 0.06));
  const horizontal = longestArithmetic(pickPeaks(rowRatio, width), rowMinStep);

  const hasVertical = Boolean(vertical);
  const hasHorizontal = Boolean(horizontal);
  const kind =
    hasVertical && hasHorizontal ? 'full' : hasVertical ? 'column' : hasHorizontal ? 'row' : 'none';

  return {
    kind,
    vertical: vertical ? vertical.sequence : [],
    horizontal: horizontal ? horizontal.sequence : [],
    verticalStep: vertical ? vertical.step : 0,
    horizontalStep: horizontal ? horizontal.step : 0,
  };
};

/**
 * 由格线生成单元格字框
 * 竖排阅读顺序：从右往左、自上而下
 */
export const boxesFromGridLines = (grid, layout = 'vertical') => {
  const { vertical, horizontal } = grid;
  if (vertical.length < 2 || horizontal.length < 2) return [];

  const boxes = [];
  for (let r = 0; r < horizontal.length - 1; r += 1) {
    for (let c = 0; c < vertical.length - 1; c += 1) {
      boxes.push({
        x: vertical[c],
        y: horizontal[r],
        width: vertical[c + 1] - vertical[c],
        height: horizontal[r + 1] - horizontal[r],
      });
    }
  }

  const cellWidth =
    (vertical[vertical.length - 1] - vertical[0]) / Math.max(1, vertical.length - 1);
  sortByReadingOrder(boxes, layout, cellWidth);

  return boxes;
};

/**
 * 切分结果：boxes 为原图坐标的矩形，layout/columns/scale 同 options 语义。
 *
 * @typedef {object} SegmentResult
 * @property {Array<{x: number, y: number, width: number, height: number}>} boxes
 * @property {string} layout
 * @property {number} columns
 * @property {number} scale
 * @property {boolean} failed
 * @property {string} [strategy]
 * @property {string} [gridKind]
 * @property {{x: number, y: number}} [gridStep]
 * @property {string} [reason]
 * @property {object} [debug]
 * @property {number} [pitch]
 * @property {number} [imageWidth]
 * @property {number} [imageHeight]
 * @property {{width: number, height: number}} [charSize]
 * @property {number} [width]
 * @property {number} [height]
 */

/**
 * 从已构建的墨迹 / 格线掩码切分单字（同步纯计算，不依赖 DOM）。
 * 由 segmentCharacters 与 golden 回归测试共用，保证夹具测的是真实切分链路。
 * 参数语义与 segmentCharacters 的 options 一致，只是把图像解码前置到调用方。
 * @param {Uint8Array} ink
 * @param {Uint8Array} [faint]
 * @param {{ width?: number, height?: number, scale?: number, imageWidth?: number, imageHeight?: number, layout?: string, hasGrid?: boolean }} [options]
 * @returns {SegmentResult}
 */
export const segmentFromMasks = (
  ink,
  faint,
  {
    width: W,
    height: H,
    scale = 1,
    imageWidth = W / scale,
    imageHeight = H / scale,
    layout: forcedLayout = 'auto',
    hasGrid = false,
  } = {},
) => {
  const gapCol = Math.max(2, Math.round(W * GAP_RATIO));
  const gapRow = Math.max(2, Math.round(H * GAP_RATIO));
  const minSizeCol = Math.max(2, Math.round(W * MIN_SIZE_RATIO));
  const minSizeRow = Math.max(2, Math.round(H * MIN_SIZE_RATIO));

  const colProfile = projectColumns(ink, W, H);
  const rowBands = findBands(projectRows(ink, W, H), {
    relInk: INK_RATIO,
    minGap: gapRow,
    minSize: minSizeRow,
  });

  // 列带先用投影找，再用字距把粘连的多列拆开
  const rawColBands = findBands(colProfile, {
    relInk: INK_RATIO,
    minGap: gapCol,
    minSize: minSizeCol,
  });
  // 仅双联 / 条幅形态放宽上限，其余版式保持 0.4W（避免锁到缩略图网格等伪周期）
  const maxPitchRatio = needsWidePitchSearch(rawColBands, W) ? 0.55 : 0.4;
  const pitchEstimate = estimatePitch(colProfile, 0.08, maxPitchRatio);
  // 单列大字特写里列投影的周期性来自笔画而非列间距：字距视为 0，
  // 既不拆列，也不触发后面的网格退化回退（否则整幅会被切成笔画级小方格）
  const singleWideColumn = isSingleWideColumn(rawColBands, rowBands, W, pitchEstimate.pitch);
  // 多列版式（正文列 + 印章列）同样可能锁到笔画级短周期：每条列带本身就是单列宽，
  // pitch 却比最窄列带还小得多，再按它拆列只会把字切成网格
  const strokeLevelPitch = isStrokeLevelPitch(rawColBands, W, pitchEstimate.pitch);
  const pitch = singleWideColumn || strokeLevelPitch ? 0 : pitchEstimate.pitch;
  const splitColBands = splitBandsByPitch(rawColBands, pitch);
  // 命中单列大字时剔除贴边细带、把窄间隙劈开的两半并回一列，
  // 否则它们会被当成第二列继续切框
  const colBands = singleWideColumn
    ? mergeNarrowGaps(
        splitColBands.filter((band) => !isNegligibleEdgeBand(band, W)),
        W,
      )
    : splitColBands;

  // 字帖一律按竖排处理（中文书法几乎都是竖排，自上而下、从右往左）；
  // 用户可在面板上手动切换横排。网格退化回退时可能改回竖排，故用 let
  let layout = forcedLayout !== 'auto' ? forcedLayout : 'vertical';

  const toSource = (box) => ({
    x: box.x / scale,
    y: box.y / scale,
    width: box.width / scale,
    height: box.height / scale,
  });

  let boxes = [];
  let columnCount = 0;
  const columnDetail = [];

  if (layout === 'vertical') {
    columnCount = colBands.length;
    // 竖排从右往左读
    // 遍历顺序无关紧要：最终顺序由 sortByReadingOrder 统一决定
    colBands.forEach((col, colIndex) => {
      const columnWidth = col.end - col.start;
      const prevCol = colBands[colIndex - 1];
      const nextCol = colBands[colIndex + 1];
      // 注意：竖排的列内是按「高度」切字，而 pitch 是横向周期，不能用于此处的等分
      const charBands = splitTallGlyphs(
        mergeSplitGlyphs(
          recoverFlatStrokes(
            ink,
            W,
            col.start,
            col.end,
            findBands(projectRows(ink, W, H, col.start, col.end), {
              relInk: INK_RATIO,
              minGap: gapRow,
              minSize: minSizeRow,
            }),
            minSizeRow,
            gapRow,
          ),
          0.25,
          columnWidth,
        ),
        columnWidth,
        1.7,
        // 让高字带的等分切点落在真实空白上，避免把行草单字水平切开
        { ink, width: W, x0: col.start, x1: col.end },
      );
      columnDetail.push({
        width: col.end - col.start,
        bands: charBands.length,
        sizes: charBands.map((b) => b.end - b.start),
      });
      charBands.forEach((band, bandIndex) => {
        // 水平扩展限额取「到相邻列带边界的距离」（列间空隙），左右独立。
        // 不再量「到最近墨迹的距离」——本字笔画穿过列边界时，最近墨迹就是笔画
        // 自己，旧算法据此把限额锁死 2px，裁掉长捺/撇尖。允许伸满列间空隙
        // （字框可重叠、宽度不必一致），但不跨进邻列；无邻居时为 Infinity。
        const gapLeft = prevCol ? col.start - prevCol.end : Infinity;
        const gapRight = nextCol ? nextCol.start - col.end : Infinity;

        // 1) 先按字自身墨迹取宽，避免略宽的字被列边界裁掉
        const measured = measureGlyphHorizontally(
          ink,
          W,
          band.start,
          band.end,
          col.start,
          col.end,
          0.6,
          gapLeft,
          gapRight,
        );
        const boxLeft = Math.min(col.start, measured.left);
        const boxRight = Math.max(col.end, measured.right);

        // 本字到上下相邻字的实际空隙（用于限制垂直扩展）
        const prevBand = charBands[bandIndex - 1];
        const nextBand = charBands[bandIndex + 1];
        const gapUp = prevBand ? band.start - prevBand.end : Infinity;
        const gapDown = nextBand ? nextBand.start - band.end : Infinity;

        // 2) 再在这个宽度内取真实上下边界，避免笔画探出被裁
        const vertical = measureGlyphVertically(
          ink,
          W,
          H,
          boxLeft,
          boxRight,
          band.start,
          band.end,
          0.6,
          gapUp,
          gapDown,
        );
        const boxTop = Math.min(band.start, vertical.top);
        const boxBottom = Math.max(band.end, vertical.bottom);

        const sourceBox = toSource({
          x: boxLeft,
          y: boxTop,
          width: boxRight - boxLeft,
          height: boxBottom - boxTop,
        });
        // 保留「简单笔画字」标记（toSource 只转坐标，标记需手动带上），
        // 供 normalizeColumnCounts 裁剪时豁免
        if (band.simpleStroke) sourceBox.simpleStroke = true;
        boxes.push(sourceBox);
      });
    });
    // 竖排的高度拆分已由 splitTallGlyphs 按列宽完成，这里不再重复按中位值拆分
    // 分列步长必须取真实字框宽度：colBands 含题款窄列 / 中缝时中位数会被压到
    // 远小于字列宽，同列内因字形宽度产生的 x 偏移会被误判成换列（见 v13）。
    sortByReadingOrder(boxes, 'vertical', median(boxes.map((box) => box.width)));
  }

  // 有格字帖：格线本身就是最可靠的分隔，直接用它生成单元格
  let gridInfo = null;
  if (hasGrid) {
    gridInfo = detectGridLines(faint, ink, W, H);
    const gridLayout = layout;
    const gridBoxes = boxesFromGridLines(gridInfo, gridLayout)
      // 空格子不该占一个「字」；有墨的格子按真实墨迹收边居中（与 buildGridBoxes 一致）
      .map((box) => refineToGlyph(ink, W, H, box))
      .filter(Boolean)
      .map(toSource);
    if (gridBoxes.length > 0) {
      return {
        boxes: gridBoxes,
        layout: gridLayout,
        columns: Math.max(0, gridInfo.vertical.length - 1),
        strategy: 'grid-lines',
        gridKind: gridInfo.kind,
        gridStep: { x: gridInfo.verticalStep / scale, y: gridInfo.horizontalStep / scale },
        scale,
        failed: false,
        charSize: {
          width: median(gridBoxes.map((box) => box.width)),
          height: median(gridBoxes.map((box) => box.height)),
        },
      };
    }
  }

  // 过滤异常块（过大 = 整页被当成一个字；过小 = 噪点）
  // 只放宽命中单列大字的宽度上限；高度上限不变，避免放过整页一个字的高框
  const maxW = (W / scale) * maxBoxWidthRatio(singleWideColumn);
  const maxH = (H / scale) * MAX_SIZE_RATIO;
  let usable = boxes.filter(
    (box) => box.width <= maxW && box.height <= maxH && box.width > 4 && box.height > 4,
  );

  // 过滤碎片：明显小于中位字块的（通常是贴边被截断的半行或噪点）
  //
  // 关键：不能只看高度。笔画简单的字（如「一」）墨迹高度天然只有正常字的
  // 1/4 左右，但它的**宽度是正常的**。真正的碎片（贴边截断的半行、噪点）
  // 通常宽高都明显偏小。
  // 因此：高度偏小但宽度正常的，判定为「笔画简单的字」并保留。
  if (usable.length >= 5) {
    // 用 75 分位而不是中位数作为「正常字」基准。
    // 原因：印章、装饰纹样会切成大量碎块（实测 t8 有 129/149 个是 12x16 碎块），
    // 把中位数拉到碎块的尺寸，导致碎片过滤完全失效。
    // 75 分位落在正常字一侧，不受碎块数量影响。
    const percentile = (arr, p) => {
      if (arr.length === 0) return 0;
      const sorted = [...arr].sort((a, b) => a - b);
      return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
    };
    // 90 分位：碎块占比极高时（如 129/149）75 分位仍落在碎块区间
    const medianW = percentile(
      usable.map((box) => box.width),
      0.9,
    );
    const medianH = percentile(
      usable.map((box) => box.height),
      0.9,
    );
    // 图片尺寸（原图坐标），用于判断「贴边」
    const imageH = H / scale;
    const edgeMargin = medianH * 0.15;

    usable = usable.filter((box) => {
      if (box.width < medianW * 0.35) return false; // 太窄：碎片/噪点
      if (box.height >= medianH * 0.45) return true; // 高度正常：保留

      // 高度偏小：只有「宽度接近正常字宽」才是笔画简单的字（如「一」）。
      // v10 阈值 0.6→0.5：水平扩展放宽后框普遍变宽，90 分位基准被抬高，
      // 0.6 会把行草里真实的小字（实测 69×66，宽比 0.575）误判成碎片删掉。
      if (box.width < medianW * 0.5) return false;

      // 但贴着图片上下边缘的矮块仍是残块（页面被截断的半行）。
      // 实测：密集字帖底部常出现 宽比 1.0、高比 0.27 的贴边残块，
      // 只按宽度判断会把它误当成「一」。
      const touchesTop = box.y <= edgeMargin;
      const touchesBottom = box.y + box.height >= imageH - edgeMargin;
      if (touchesTop || touchesBottom) return false;

      return true;
    });
  }

  // 字距估计 + 退化检测：
  // 字距过密时投影切不开（整列被当成一个字），此时改用规则网格拟合
  let strategy = 'projection';
  const debug = {
    projectionBoxes: usable.length,
    medianWidth: Math.round(median(usable.map((b) => b.width))),
    medianHeight: Math.round(median(usable.map((b) => b.height))),
    pitchInSource: Math.round(pitch / scale),
    columns: colBands.length,
    rawColumns: rawColBands.length,
    singleWideColumn,
    strokeLevelPitch,
    edgeBands: rawColBands.filter((band) => isNegligibleEdgeBand(band, W)).length,
    maxWidthRatio: maxBoxWidthRatio(singleWideColumn),
    columnDetail,
  };
  if (pitch > 0) {
    // 注意：usable 里的框已经是原图坐标（toSource 转过），字距也要换算到原图尺度
    const pitchInSource = pitch / scale;
    const medianWidth = median(usable.map((box) => box.width));
    const medianHeight = median(usable.map((box) => box.height));
    const degenerate =
      usable.length === 0 ||
      medianWidth > pitchInSource * 1.8 ||
      medianHeight > pitchInSource * 1.8;

    if (degenerate) {
      // 网格模式下投影判定已失效，回落到书法默认的竖排（用户可手动切换）
      const gridLayout = forcedLayout !== 'auto' ? forcedLayout : 'vertical';
      const gridBoxes = buildGridBoxes(ink, W, H, pitch, gridLayout).map(toSource);
      if (gridBoxes.length > 0) {
        usable = gridBoxes;
        strategy = 'grid';
        layout = gridLayout;
      }
    }
  }

  // 列内字数归一（去掉多出来的残块）
  if (usable.length > 0) {
    const ranges = colBands.map((band) => ({ start: band.start / scale, end: band.end / scale }));
    usable = normalizeColumnCounts(usable, ranges, layout);
    // 归一过程会按分组重建数组，这里恢复阅读顺序。
    // 步长用框宽中位数而非列带中位数：带题款的双联会把列带中位数压到 1/3，
    // 使排序退化成按 x 降序，左联尾部几个字倒序（v13）。
    const columnWidth = median(usable.map((box) => box.width));
    sortByReadingOrder(usable, layout, columnWidth);
  }

  if (usable.length === 0) {
    return { boxes: [], layout, columns: columnCount, scale, failed: true, reason: 'empty' };
  }

  return {
    boxes: usable,
    layout,
    columns: columnCount,
    strategy,
    debug,
    pitch: pitch / scale,
    scale,
    // 原图尺寸：调用方用它判断缓存是否仍与当前图片匹配（由入参传入）
    imageWidth,
    imageHeight,
    failed: false,
    charSize: {
      width: median(usable.map((box) => box.width)),
      height: median(usable.map((box) => box.height)),
    },
  };
};

/**
 * segmentCharacters 的实现已挪到 ./segmentWorkerClient（切分计算进 Worker，
 * 主线程只留解码与掩码构建）。这里不再导出入口，组件统一从 client 引入。
 */
