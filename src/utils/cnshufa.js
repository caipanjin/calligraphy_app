/**
 * cnshufa.com（中国书法网）字帖接入 —— 纯解析与 URL 构造
 *
 * 这里刻意**不引入任何网络库**：所有函数都是纯函数，可以在 node 里直接单测
 * （见 scripts/test-cnshufa.mjs）。真正的抓取放在组件里走 httpClient，
 * 因为 Web 端要经 vite 代理、原生端要经 CapacitorHttp 带 Referer。
 *
 * 站点结构（2026-11 实测）：
 *   册页目录   /xingzhi/ceye.html?page=N   → <a class="card vol-card" href="/zuopin/{slug}.html">
 *   作品页     /zuopin/{slug}.html         → window.VOL = {id, name, pages:[{img,w,h}]}
 *   书家页     /shufajia/{slug}.html       → 「册页作品」区的 vol-card（与目录互补）
 *   图床       https://imgs.cnshufa.com:8443/image/{volId}/p01.jpg
 *
 * ⚠️ 图床有 Referer 白名单：必须带 Referer: https://cnshufa.com/，
 *    否则一律 404（不是 403）。且响应无 CORS 头，浏览器不能直连。
 */

import { SHUFA_T2S_PAIRS } from '../data/shufaSimplify.js';

export const SHUFA_SITE = 'https://cnshufa.com';
export const SHUFA_CDN = 'https://imgs.cnshufa.com:8443';

/** 图床防盗链要求的 Referer */
export const SHUFA_REFERER = `${SHUFA_SITE}/`;

/** 抓页面用的请求头（站点不校验 UA，但带上更像正常浏览器） */
export const SHUFA_PAGE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'zh-CN,zh;q=0.9',
};

/** 是否为 cnshufa 的链接（用于识别深链、剪贴板内容） */
export const isShufaUrl = (url) =>
  /^https?:\/\/(www\.)?cnshufa\.com\//i.test(String(url || '').trim());

/** 从任意文本里挑出第一个 cnshufa 作品链接 */
export const pickShufaUrl = (text) => {
  const match = /https?:\/\/(?:www\.)?cnshufa\.com\/zuopin\/[A-Za-z0-9._-]+\.html/i.exec(
    String(text || ''),
  );
  return match ? match[0] : '';
};

/** 作品页地址 */
export const volPageUrl = (slug) => `${SHUFA_SITE}/zuopin/${slug}.html`;

/** 书家页地址 */
export const authorPageUrl = (slug) => `${SHUFA_SITE}/shufajia/${slug}.html`;

/** 册页列表页地址（第 33 页起才有册页，App 不依赖它，只用于自检/更新） */
export const ceyePageUrl = (page = 1) => `${SHUFA_SITE}/xingzhi/ceye.html?page=${page}`;

/** 册页封面（720×539，约 65KB）：列表页唯一可用的封面尺寸 */
export const coverUrl = (volId) => `${SHUFA_CDN}/image/${volId}/preview.jpg`;

/** 册页单页原图，img 形如 "p01.jpg" */
export const pageImageUrl = (volId, img) => `${SHUFA_CDN}/image/${volId}/${img}`;

/** 册页单页缩略图（480px 宽），img 形如 "p01.jpg" → thumb_p01.jpg */
export const pageThumbUrl = (volId, img) => `${SHUFA_CDN}/image/${volId}/thumb_${img}`;

/**
 * 由页序号推页文件名（仅在拿不到 pages[] 时兜底用）。
 *
 * 实测（v901190 共 882 页）：p01.jpg / p99.jpg / p100.jpg / p882.jpg 都存在，
 * 而 p1.jpg / p001.jpg / p883.jpg 都是 404 —— 即**至少两位补零，超过 99 自然三位**，
 * 与总页数无关。所以固定 padStart(2) 即可。
 */
export const guessPageImage = (index) => `p${String(index + 1).padStart(2, '0')}.jpg`;

const decodeEntities = (text) =>
  String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();

/**
 * 从 `{` 开始按括号配平截取一个完整 JSON 对象字面量。
 * 不能用贪婪/懒惰正则：pages 里是对象数组，`};` 也可能出现在字符串里。
 */
export const sliceBalancedObject = (text, startIndex) => {
  if (typeof text !== 'string' || startIndex < 0 || text[startIndex] !== '{') return '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(startIndex, i + 1);
    }
  }
  return '';
};

/**
 * 解析作品页里的 window.VOL。
 * @returns {{id, name, pages: Array<{img, w, h}>, imgCdn} | null}
 */
export const parseVolHtml = (html) => {
  if (typeof html !== 'string') return null;
  const cdnMatch = /window\.IMG_CDN\s*=\s*['"]([^'"]+)['"]/.exec(html);
  const imgCdn = cdnMatch ? cdnMatch[1] : SHUFA_CDN;

  const marker = html.indexOf('window.VOL=');
  if (marker < 0) return null;
  const braceIndex = html.indexOf('{', marker);
  const literal = sliceBalancedObject(html, braceIndex);
  if (!literal) return null;

  let data;
  try {
    data = JSON.parse(literal);
  } catch {
    return null;
  }
  if (!data || !data.id || !Array.isArray(data.pages) || data.pages.length === 0) return null;

  return {
    id: String(data.id),
    name: decodeEntities(data.name || ''),
    imgCdn,
    pages: data.pages
      .filter((page) => page && page.img)
      .map((page) => ({
        img: String(page.img),
        width: Number(page.w) || 0,
        height: Number(page.h) || 0,
      })),
  };
};

/** 解析作品页里的 window.PANO（长卷，App 目前只用来提示「暂不支持」） */
export const parsePanoHtml = (html) => {
  if (typeof html !== 'string') return null;
  const marker = html.indexOf('window.PANO=');
  if (marker < 0) return null;
  const braceIndex = html.indexOf('{', marker);
  const literal = sliceBalancedObject(html, braceIndex);
  if (!literal) return null;
  try {
    const data = JSON.parse(literal);
    return data && data.id ? { id: String(data.id), name: decodeEntities(data.name || '') } : null;
  } catch {
    return null;
  }
};

/**
 * 从列表页 / 书家页里抽 vol-card。
 * @returns {Array<{id, slug, name, pages}>}
 */
export const parseVolCards = (html) => {
  if (typeof html !== 'string') return [];
  const cards = [];
  const seen = new Set();
  const pattern = /<a class="card vol-card" href="\/zuopin\/([^"]+)\.html">([\s\S]*?)<\/a>/g;
  let match;
  while ((match = pattern.exec(html))) {
    const slug = match[1];
    const body = match[2];
    const cover = /\/image\/(v\d+)\/preview\.jpg/.exec(body);
    const name = /<span class="name">([\s\S]*?)<\/span>/.exec(body);
    const dim = /<span class="dim">(\d+)\s*页<\/span>/.exec(body);
    if (!cover || !name) continue;
    if (seen.has(cover[1])) continue;
    seen.add(cover[1]);
    cards.push({
      id: cover[1],
      slug,
      name: decodeEntities(name[1].replace(/<[^>]+>/g, '')),
      pages: dim ? Number(dim[1]) : 0,
    });
  }
  return cards;
};

/**
 * 书家页里的「册页作品」区（从该标题到下一个 h2），没有则退回整页。
 * 只截这一段可以少解析 90% 的无关 DOM，也避免把「代表作品」里的长卷算进来。
 */
export const sliceAuthorVolSection = (html) => {
  if (typeof html !== 'string') return '';
  const start = html.indexOf('册页作品');
  // 没有这个标题说明这位书家没有册页（例如王珣，4 件全是长卷）。
  // 这里必须返回空串而不是整页：整页里「代表作品」也可能有 .vol-card 样式的卡片，
  // 当成册页返回会让用户点进去看到空列表。
  if (start < 0) return '';
  const next = html.indexOf('<h2', start + 4);
  return next < 0 ? html.slice(start) : html.slice(start, next);
};

/** 书家页 → 册页列表 */
export const parseAuthorVols = (html) => parseVolCards(sliceAuthorVolSection(html));

/**
 * 由「册页 id + 页数」直接造出页列表。
 *
 * 内置目录里已记录了每册的页数，而页文件名是确定规律（p01.jpg…），
 * 所以列页、选页、下载全都不需要抓作品页——目录路径可完全离线工作。
 * @returns {Array<{img, width, height}>} width/height 未知时为 0
 */
export const buildPages = (volId, count) => {
  const total = Number(count) || 0;
  const safe = Math.max(0, Math.min(total, 2000));
  return Array.from({ length: safe }, (_, index) => ({
    img: guessPageImage(index),
    width: 0,
    height: 0,
  }));
};

/**
 * 按 App 单本上限截断页列表。
 * 站点上存在 882 页的超大册页，直接全下会把 iOS 内存打爆，
 * 所以调用方需要知道「被截断了」并给用户提示。
 */
export const clampPages = (pages, limit) => {
  const list = Array.isArray(pages) ? pages : [];
  const max = Number(limit) > 0 ? Number(limit) : list.length;
  const kept = list.slice(0, max);
  return { pages: kept, total: list.length, truncated: list.length > max };
};

/* ---------------- 搜索 ---------------- */

/**
 * 繁→简映射表：3156 组「繁体简体」首尾相接成一个字符串。
 * ⚠️ 必须按**码点**切分而不是按 UTF-16 下标：表里含 𪩘、𤩽 等扩展区汉字，
 * 它们在 JS 字符串里占 2 个下标，用 i += 2 会把整张表错位。
 */
const T2S = new Map();
{
  const points = Array.from(SHUFA_T2S_PAIRS);
  for (let i = 0; i + 1 < points.length; i += 2) {
    T2S.set(points[i], points[i + 1]);
  }
}

/**
 * 搜索归一化：去空白、转小写、繁转简。
 * 作品名是繁体（「晉 王獻之 相過帖」），用户输入多为简体（「王献之」），
 * 两边都过一遍这个函数才能互相命中。
 */
export const normalizeForSearch = (text) => {
  const raw = String(text || '');
  let out = '';
  for (const ch of raw) {
    if (/\s/.test(ch)) continue;
    out += T2S.get(ch) || ch;
  }
  return out.toLowerCase();
};

/** 本地目录检索：按标题 / 书家 / 朝代模糊匹配（全角空格也能搜） */
export const searchVols = (vols, { query = '', dynasty = '', author = '' } = {}) => {
  const list = Array.isArray(vols) ? vols : [];
  const keyword = normalizeForSearch(query);
  const wantDynasty = String(dynasty || '');
  const wantAuthor = String(author || '');
  return list.filter((vol) => {
    if (wantDynasty && vol.dynasty !== wantDynasty) return false;
    if (wantAuthor && vol.author !== wantAuthor) return false;
    if (!keyword) return true;
    const haystack = normalizeForSearch(
      `${vol.name || ''}${vol.author || ''}${vol.title || ''}${vol.dynasty || ''}`,
    );
    return haystack.includes(keyword);
  });
};

/** 书家检索（名录 2671 位，本地过滤即可） */
export const searchAuthors = (authors, query = '') => {
  const list = Array.isArray(authors) ? authors : [];
  const keyword = normalizeForSearch(query);
  if (!keyword) return list;
  return list.filter(([dynasty, name]) =>
    normalizeForSearch(`${name}${dynasty}`).includes(keyword),
  );
};
