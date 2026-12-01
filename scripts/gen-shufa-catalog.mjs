/**
 * 生成内置「字帖库」目录数据（src/data/shufaCatalog.js + src/data/shufaAuthors.js）
 *
 * 数据来源：cnshufa.com（中国书法网）
 *   - 册页目录：/xingzhi/ceye.html?page=1..51，第 33 页起才是册页（vol-card）
 *   - 书家名录：/shufajia/ 单页侧栏（朝代 → 书家，含作品件数）
 *
 * 站点结构会变，所以数据是「离线快照」：App 不联网也能列目录、搜索；
 * 只有取具体作品的逐页图时才回源。需要更新时重跑本脚本即可：
 *
 *   node scripts/gen-shufa-catalog.mjs
 *
 * 注意：站点对图片有 Referer 白名单，但 HTML 页面本身可直接抓取。
 */
import fs from 'node:fs';
import path from 'node:path';

import { parseVolName } from '../src/utils/shufaNames.js';

const SITE = 'https://cnshufa.com';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const OUT_DIR = path.resolve('src/data');
const CACHE_DIR = path.resolve('scripts/.cache/shufa');
const CEYE_PAGES = 51;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SNAPSHOT_CATALOG = path.join(CACHE_DIR, 'snapshot-catalog.json');
const SNAPSHOT_AUTHORS = path.join(CACHE_DIR, 'snapshot-authors.json');

/** 抓页面，带磁盘缓存（重跑脚本时不必再打站点） */
const fetchHtml = async (url, attempt = 0) => {
  const cached = path.join(CACHE_DIR, `${Buffer.from(url).toString('base64url')}.html`);
  if (fs.existsSync(cached)) return fs.readFileSync(cached, 'utf8');
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': UA, Referer: `${SITE}/` },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const html = await response.text();
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(cached, html);
    return html;
  } catch (error) {
    if (attempt >= 3) throw error;
    await sleep(600 * (attempt + 1));
    return fetchHtml(url, attempt + 1);
  }
};

/** 限并发抓取，避免把站点打挂 */
const fetchAll = async (urls, concurrency = 4) => {
  const results = new Array(urls.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < urls.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await fetchHtml(urls[index]);
      process.stdout.write(`\r  抓取 ${index + 1}/${urls.length}`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  process.stdout.write('\n');
  return results;
};

const decodeEntities = (text) =>
  String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim();

/** 从册页列表页里抽 vol-card（作品页 URL、封面、标题、页数） */
const parseVolCards = (html) => {
  const cards = [];
  const pattern = /<a class="card vol-card" href="\/zuopin\/([^"]+)\.html">([\s\S]*?)<\/a>/g;
  let match;
  while ((match = pattern.exec(html))) {
    const slug = match[1];
    const body = match[2];
    const cover = /<img src="[^"]*?\/image\/(v\d+)\/preview\.jpg"/.exec(body);
    const name = /<span class="name">([\s\S]*?)<\/span>/.exec(body);
    const dim = /<span class="dim">(\d+)\s*页<\/span>/.exec(body);
    if (!cover || !name) continue;
    cards.push({
      id: cover[1],
      slug,
      name: decodeEntities(name[1].replace(/<[^>]+>/g, '')),
      pages: dim ? Number(dim[1]) : 0,
    });
  }
  return cards;
};

/** 书家名录侧栏：朝代 → 书家（slug + 件数） */
const parseAuthors = (html) => {
  const authors = [];
  let dynasty = '';
  const pattern =
    /<div class="cat-item( sub)?"[^>]*><a href="([^"]+)">([^<]+)<\/a><span class="cnt">(\d+)<\/span>/g;
  let match;
  while ((match = pattern.exec(html))) {
    const [, sub, href, rawName, rawCount] = match;
    const name = decodeEntities(rawName);
    if (!sub) {
      if (href.startsWith('/chaodai/')) dynasty = name;
      continue;
    }
    if (!href.startsWith('/shufajia/')) continue;
    const slug = href.replace('/shufajia/', '').replace(/\.html$/, '');
    authors.push({ dynasty, name, slug, count: Number(rawCount) });
  }
  return authors;
};

/**
 * 取原始数据：优先抓站点，站点不可达时回落到磁盘快照。
 *
 * cnshufa.com 会时不时整站不可达（实测过连接超时），这时仍然要能重建
 * 目录数据——快照里存的 {slug: [name, pages]} 与书家名录已足够。
 */
const loadSource = async () => {
  try {
    console.log('1/3 抓取册页目录…');
    const pageUrls = Array.from(
      { length: CEYE_PAGES },
      (_, i) => `${SITE}/xingzhi/ceye.html?page=${i + 1}`,
    );
    const pageHtmls = await fetchAll(pageUrls);
    const byId = new Map();
    pageHtmls.forEach((html) => {
      parseVolCards(html).forEach((card) => {
        if (!byId.has(card.id)) byId.set(card.id, card);
      });
    });
    console.log(`  册页 ${byId.size} 件`);

    console.log('2/3 抓取书家名录…');
    const authorHtml = await fetchHtml(`${SITE}/shufajia/`);
    const authors = parseAuthors(authorHtml);
    console.log(`  书家 ${authors.length} 位`);
    return { byId, authors };
  } catch (error) {
    if (!fs.existsSync(SNAPSHOT_CATALOG) || !fs.existsSync(SNAPSHOT_AUTHORS)) throw error;
    console.warn(`  站点不可达（${error.message}），改用磁盘快照重建目录`);
    const raw = JSON.parse(fs.readFileSync(SNAPSHOT_CATALOG, 'utf8'));
    const byId = new Map();
    Object.entries(raw).forEach(([id, [slug, name, pages]]) => {
      byId.set(id, { id, slug, name, pages });
    });
    const authors = JSON.parse(fs.readFileSync(SNAPSHOT_AUTHORS, 'utf8')).map(
      ([dynasty, name, slug, count]) => ({ dynasty, name, slug, count }),
    );
    console.log(`  快照：册页 ${byId.size} 件，书家 ${authors.length} 位`);
    return { byId, authors };
  }
};

const main = async () => {
  const { byId, authors } = await loadSource();

  // 用书家名录补全「朝代」：作品名格式不统一（有 39 件只有两段），
  // 不能硬按「朝代 书家 作品」三段切。
  const dynastySet = new Set();
  // 同名书家可能跨朝代（「佚名」就同时出现在先秦、秦汉、唐…），
  // 只有朝代唯一时才敢用它补全，否则留空，宁缺勿错。
  const dynastyOf = new Map();
  authors.forEach((author) => {
    if (author.dynasty) dynastySet.add(author.dynasty);
    const seen = dynastyOf.get(author.name);
    if (!seen) dynastyOf.set(author.name, new Set([author.dynasty]));
    else seen.add(author.dynasty);
  });

  console.log('3/3 写入数据文件…');
  const vols = [];
  const nameContext = { dynasties: dynastySet, authors: dynastyOf };
  byId.forEach((card) => {
    // 标题格式不统一（三段/两段/无空格/首段是帖名），统一交给 parseVolName 处理
    const parsed = parseVolName(card.name, nameContext);
    vols.push({
      id: card.id,
      slug: card.slug,
      name: card.name,
      dynasty: parsed.dynasty,
      author: parsed.author,
      title: parsed.title,
      pages: card.pages,
    });
  });
  // 稳定排序：朝代（按名录出现顺序）→ 书家 → 标题
  const dynastyOrder = new Map();
  authors.forEach((author) => {
    if (author.dynasty && !dynastyOrder.has(author.dynasty))
      dynastyOrder.set(author.dynasty, dynastyOrder.size);
  });
  vols.sort((a, b) => {
    const da = dynastyOrder.has(a.dynasty) ? dynastyOrder.get(a.dynasty) : 999;
    const db = dynastyOrder.has(b.dynasty) ? dynastyOrder.get(b.dynasty) : 999;
    if (da !== db) return da - db;
    if (a.author !== b.author) return a.author.localeCompare(b.author, 'zh-Hans-CN');
    return a.name.localeCompare(b.name, 'zh-Hans-CN');
  });

  fs.mkdirSync(OUT_DIR, { recursive: true });

  const catalogFile = path.join(OUT_DIR, 'shufaCatalog.js');
  const catalogBody = `/**
 * 内置「字帖库」目录（离线快照，勿手改）
 *
 * 由 scripts/gen-shufa-catalog.mjs 从 cnshufa.com 生成：
 *   数据源  /xingzhi/ceye.html（册页形制，第 33 页起为册页）
 *   条目数  ${vols.length}
 *   生成于  ${new Date().toISOString()}
 *
 * 字段：id = 站点卷号（图床路径 /image/{id}/p01.jpg）
 *       slug = 作品页 /zuopin/{slug}.html
 *       pages = 页数（与作品页 window.VOL.pages 长度一致）
 */
export const SHUFA_VOLS = ${JSON.stringify(vols, null, 0).replace(/\},\{/g, '},\n{')};

/** 全部朝代（按站点名录顺序，用于筛选条） */
export const SHUFA_DYNASTIES = ${JSON.stringify([...dynastyOrder.keys()], null, 0)};

export const SHUFA_SOURCE = {
  site: 'https://cnshufa.com',
  generatedAt: '${new Date().toISOString()}',
  total: ${vols.length}
};
`;
  fs.writeFileSync(catalogFile, catalogBody);

  const authorFile = path.join(OUT_DIR, 'shufaAuthors.js');
  const authorBody = `/**
 * 内置书家名录（离线快照，勿手改）
 *
 * 由 scripts/gen-shufa-catalog.mjs 从 cnshufa.com/shufajia/ 生成。
 * 每项 [朝代, 书家名, slug]，slug 用于 /shufajia/{slug}.html。
 * 共 ${authors.length} 位。书家页的「册页作品」区与内置册页目录互补。
 */
export const SHUFA_AUTHORS = ${JSON.stringify(
    authors.map((a) => [a.dynasty, a.name, a.slug, a.count]),
    null,
    0,
  ).replace(/\],\[/g, '],\n[')};

export const SHUFA_AUTHOR_TOTAL = ${authors.length};
`;
  fs.writeFileSync(authorFile, authorBody);

  const kb = (file) => `${(fs.statSync(file).size / 1024).toFixed(1)}KB`;
  console.log(`  完成：${catalogFile} ${kb(catalogFile)}，${authorFile} ${kb(authorFile)}`);
  const over = vols.filter((vol) => vol.pages > 30).length;
  console.log(`  其中 ${over} 件超过 30 页（App 单本上限），导入时会截断`);
};

main().catch((error) => {
  console.error('生成失败：', error);
  process.exit(1);
});
