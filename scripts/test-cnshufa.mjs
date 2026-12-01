/** cnshufa 字帖接入的单元测试（纯函数，不联网） */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SHUFA_SITE,
  SHUFA_CDN,
  SHUFA_REFERER,
  SHUFA_PAGE_HEADERS,
  isShufaUrl,
  pickShufaUrl,
  volPageUrl,
  authorPageUrl,
  ceyePageUrl,
  coverUrl,
  pageImageUrl,
  pageThumbUrl,
  guessPageImage,
  sliceBalancedObject,
  parseVolHtml,
  parsePanoHtml,
  parseVolCards,
  sliceAuthorVolSection,
  parseAuthorVols,
  buildPages,
  clampPages,
  normalizeForSearch,
  searchVols,
  searchAuthors,
} from '../src/utils/cnshufa.js';
import { canonicalDynasty, parseVolName } from '../src/utils/shufaNames.js';

let passed = 0;
const check = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.log(`FAIL  ${name} — ${error.message}`);
    process.exitCode = 1;
  }
};

const fixture = (name) => {
  const file = path.join(process.cwd(), 'scripts', 'fixtures', name);
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf8');
};

/* ---------------- 常量与 URL ---------------- */

check('常量：站点与图床', () => {
  assert.equal(SHUFA_SITE, 'https://cnshufa.com');
  assert.equal(SHUFA_CDN, 'https://imgs.cnshufa.com:8443');
  assert.equal(SHUFA_REFERER, 'https://cnshufa.com/');
  assert.ok(SHUFA_PAGE_HEADERS['User-Agent'].includes('Mozilla'));
});

check('isShufaUrl：识别与拒绝', () => {
  assert.equal(isShufaUrl('https://cnshufa.com/zuopin/a.html'), true);
  assert.equal(isShufaUrl('http://www.cnshufa.com/shufajia/wang.html'), true);
  assert.equal(isShufaUrl('https://cnshufa.com.evil.com/x'), false);
  assert.equal(isShufaUrl('https://mp.weixin.qq.com/s/abc'), false);
  assert.equal(isShufaUrl(''), false);
  assert.equal(isShufaUrl(null), false);
});

check('pickShufaUrl：从分享文本里挑链接', () => {
  const text = '这幅好看 https://cnshufa.com/zuopin/song-mi-fu-shi-ce.html 分享自中国书法网';
  assert.equal(pickShufaUrl(text), 'https://cnshufa.com/zuopin/song-mi-fu-shi-ce.html');
  assert.equal(pickShufaUrl('没有链接'), '');
  assert.equal(pickShufaUrl('https://cnshufa.com/shufajia/wang.html'), '');
});

check('URL 构造', () => {
  assert.equal(volPageUrl('abc'), 'https://cnshufa.com/zuopin/abc.html');
  assert.equal(authorPageUrl('wang-xi-zhi'), 'https://cnshufa.com/shufajia/wang-xi-zhi.html');
  assert.equal(ceyePageUrl(33), 'https://cnshufa.com/xingzhi/ceye.html?page=33');
  assert.equal(coverUrl('v905437'), 'https://imgs.cnshufa.com:8443/image/v905437/preview.jpg');
  assert.equal(
    pageImageUrl('v905437', 'p01.jpg'),
    'https://imgs.cnshufa.com:8443/image/v905437/p01.jpg',
  );
  assert.equal(
    pageThumbUrl('v905437', 'p01.jpg'),
    'https://imgs.cnshufa.com:8443/image/v905437/thumb_p01.jpg',
  );
});

check('guessPageImage：至少两位补零，超 99 自然三位', () => {
  assert.equal(guessPageImage(0), 'p01.jpg');
  assert.equal(guessPageImage(9), 'p10.jpg');
  assert.equal(guessPageImage(99), 'p100.jpg');
  assert.equal(guessPageImage(881), 'p882.jpg');
  // 实测 882 页的册页首图仍是 p01.jpg 而不是 p001.jpg
  assert.equal(guessPageImage(0, 882), 'p01.jpg');
});

/* ---------------- JSON 截取 ---------------- */

check('sliceBalancedObject：括号配平', () => {
  const text = 'window.VOL={"a":1,"b":{"c":2}};';
  const start = text.indexOf('{');
  const sliced = sliceBalancedObject(text, start);
  assert.equal(sliced, '{"a":1,"b":{"c":2}}');
  assert.deepEqual(JSON.parse(sliced), { a: 1, b: { c: 2 } });
});

check('sliceBalancedObject：字符串里的括号不干扰', () => {
  const text = 'x = {"name":"相過帖（{测试}）","n":1} ;';
  const sliced = sliceBalancedObject(text, text.indexOf('{'));
  assert.deepEqual(JSON.parse(sliced), { name: '相過帖（{测试}）', n: 1 });
});

check('sliceBalancedObject：转义引号不提前结束', () => {
  const text = '{"name":"a\\"b{c}","ok":true}';
  const sliced = sliceBalancedObject(text, 0);
  assert.deepEqual(JSON.parse(sliced), { name: 'a"b{c}', ok: true });
});

check('sliceBalancedObject：不配平时返回空串', () => {
  assert.equal(sliceBalancedObject('{"a":1', 0), '');
  assert.equal(sliceBalancedObject('no json', 0), '');
});

/* ---------------- 作品页解析 ---------------- */

const VOL_HTML = `<!doctype html><html><body>
<h1 class="work-title">晉 王獻之 相過帖</h1>
<script>window.IMG_CDN='https://imgs.cnshufa.com:8443'</script>
<script>
window.VOL={"id":"v905437","name":"晉 王獻之 相過帖（台北故宫博物院藏）","pages":[
{"img":"p01.jpg","w":3055,"h":2291},
{"img":"p02.jpg","w":3055,"h":2291},
{"img":"p03.jpg","w":3055,"h":2291}],
"backUrl":"/shufajia/wang-xian-zhi.html","authorUrl":"/shufajia/wang-xian-zhi.html"};
</script>
<div class="page-grid" id="pageGrid">
<a class="page-item" data-page="1" href="#page1"><img src="https://imgs.cnshufa.com:8443/image/v905437/thumb_p01.jpg"><span class="pn">1</span></a>
</div>
</body></html>`;

check('parseVolHtml：解析 id/name/pages', () => {
  const parsed = parseVolHtml(VOL_HTML);
  assert.ok(parsed, '应能解析');
  assert.equal(parsed.id, 'v905437');
  assert.equal(parsed.name, '晉 王獻之 相過帖（台北故宫博物院藏）');
  assert.equal(parsed.pages.length, 3);
  assert.deepEqual(parsed.pages[0], { img: 'p01.jpg', width: 3055, height: 2291 });
  assert.equal(parsed.imgCdn, 'https://imgs.cnshufa.com:8443');
});

check('parseVolHtml：缺 IMG_CDN 时回落到默认图床', () => {
  const html = VOL_HTML.replace(
    "<script>window.IMG_CDN='https://imgs.cnshufa.com:8443'</script>",
    '',
  );
  const parsed = parseVolHtml(html);
  assert.equal(parsed.imgCdn, SHUFA_CDN);
});

check('parseVolHtml：长卷（PANO）返回 null', () => {
  const html = '<script>window.PANO={"id":144628,"name":"x","levels":[]};</script>';
  assert.equal(parseVolHtml(html), null);
  assert.equal(parsePanoHtml(html).id, '144628');
});

check('parseVolHtml：空页数组也返回 null', () => {
  const html = '<script>window.VOL={"id":"v1","name":"x","pages":[]};</script>';
  assert.equal(parseVolHtml(html), null);
});

check('parseVolHtml：HTML 非法输入不抛错', () => {
  assert.equal(parseVolHtml(''), null);
  assert.equal(parseVolHtml('<html>nothing</html>'), null);
  assert.equal(parseVolHtml(null), null);
});

/* ---------------- 列表页 / 书家页 ---------------- */

const CARD_HTML = `
<a class="card vol-card" href="/zuopin/song-mi-fu-duo-jing-lou-shi-ce.html">
  <span class="thumb"><img src="https://imgs.cnshufa.com:8443/image/v902449/preview.jpg" alt="宋 米芾 多景楼诗册 册页封面"></span>
  <span class="t"><span class="name">宋 米芾 多景楼诗册</span>
  <span class="meta"><span class="author">册页</span><span class="dim">32 页</span><span class="views">1234</span></span></span>
</a>
<a class="card" href="/zuopin/some-scroll.html"><span class="name">长卷作品</span></a>
<a class="card vol-card" href="/zuopin/yuan-xian-jun-mu-zhi.html">
  <span class="thumb"><img src="https://imgs.cnshufa.com:8443/image/v900001/preview.jpg" alt="元显儁墓志（拓本册） 册页封面"></span>
  <span class="t"><span class="name">元显儁墓志（拓本册）</span>
  <span class="meta"><span class="author">册页</span><span class="dim">8 页</span></span></span>
</a>`;

check('parseVolCards：只取 vol-card，忽略普通长卷卡片', () => {
  const cards = parseVolCards(CARD_HTML);
  assert.equal(cards.length, 2);
  assert.equal(cards[0].id, 'v902449');
  assert.equal(cards[0].slug, 'song-mi-fu-duo-jing-lou-shi-ce');
  assert.equal(cards[0].name, '宋 米芾 多景楼诗册');
  assert.equal(cards[0].pages, 32);
  assert.equal(cards[1].pages, 8);
});

check('parseVolCards：无匹配返回空数组', () => {
  assert.deepEqual(parseVolCards('<div>空</div>'), []);
  assert.deepEqual(parseVolCards(''), []);
});

const AUTHOR_HTML = `<html><body>
<h2 class="h2">册页作品</h2>
<div class="grid">${CARD_HTML}</div>
<h2 class="h2">代表作品</h2>
<div class="grid"><a class="card vol-card" href="/zuopin/should-not-appear.html">
  <img src="https://imgs.cnshufa.com:8443/image/v999999/preview.jpg"><span class="name">不该出现</span>
  <span class="dim">1 页</span></a></div>
</body></html>`;

check('sliceAuthorVolSection：只截「册页作品」到下一个 h2', () => {
  const section = sliceAuthorVolSection(AUTHOR_HTML);
  assert.ok(section.includes('多景楼诗册'));
  assert.ok(!section.includes('不该出现'));
});

check('parseAuthorVols：解析书家页册页列表', () => {
  const cards = parseAuthorVols(AUTHOR_HTML);
  assert.equal(cards.length, 2);
  assert.equal(cards[0].id, 'v902449');
});

check('parseAuthorVols：没有「册页作品」区返回空数组', () => {
  assert.deepEqual(parseAuthorVols('<html><body>无</body></html>'), []);
});

check('parseAuthorVols：有「全部作品」字样但没有册页区，不能误抓长卷', () => {
  // 王珣就是这种情况：4 件作品全是长卷，页面里连「册页作品」标题都没有。
  // 早期 sliceAuthorVolSection 找不到标题时会返回整页 HTML，
  // 于是把「代表作品」里的卡片也当成册页，点进去是空列表。
  const html = `<html><body>
    <h2 class="h2">代表作品</h2>
    <div class="grid"><a class="card vol-card" href="/zuopin/bo-yuan-tie.html">
      <img src="https://imgs.cnshufa.com:8443/image/v900001/preview.jpg"><span class="name">伯远帖</span>
      <span class="dim">1 页</span></a></div>
    <h2 class="h2">全部作品（4 件）</h2>
  </body></html>`;
  assert.deepEqual(parseAuthorVols(html), []);
});

/* ---------------- 页数截断与搜索 ---------------- */

check('clampPages：按上限截断并保留原始总数', () => {
  const pages = Array.from({ length: 40 }, (_, i) => ({ img: `p${i + 1}.jpg` }));
  const result = clampPages(pages, 30);
  assert.equal(result.pages.length, 30);
  assert.equal(result.total, 40);
  assert.equal(result.truncated, true);
  assert.equal(clampPages(pages.slice(0, 5), 30).truncated, false);
});

const VOLS = [
  {
    id: 'v1',
    slug: 's1',
    name: '晉 王羲之 蘭亭序',
    dynasty: '魏晋南北朝',
    author: '王羲之',
    title: '蘭亭序',
    pages: 10,
  },
  {
    id: 'v2',
    slug: 's2',
    name: '宋 米芾 多景楼诗册',
    dynasty: '宋辽金',
    author: '米芾',
    title: '多景楼诗册',
    pages: 32,
  },
  {
    id: 'v3',
    slug: 's3',
    name: '元 赵孟頫 洛神赋册',
    dynasty: '元',
    author: '赵孟頫',
    title: '洛神赋册',
    pages: 6,
  },
];

check('searchVols：空条件返回全部', () => {
  assert.equal(searchVols(VOLS, {}).length, 3);
  assert.equal(searchVols(VOLS).length, 3);
});

check('searchVols：按关键词匹配作品名/书家/标题', () => {
  assert.equal(searchVols(VOLS, { query: '兰亭' }).length, 1);
  assert.equal(searchVols(VOLS, { query: '蘭亭' }).length, 1);
  assert.equal(searchVols(VOLS, { query: '米芾' })[0].id, 'v2');
  assert.equal(searchVols(VOLS, { query: '多景' })[0].id, 'v2');
  assert.equal(searchVols(VOLS, { query: '不存在的词' }).length, 0);
});

check('searchVols：按朝代过滤，可与关键词组合', () => {
  assert.equal(searchVols(VOLS, { dynasty: '元' }).length, 1);
  assert.equal(searchVols(VOLS, { dynasty: '元', query: '米芾' }).length, 0);
  assert.equal(searchVols(VOLS, { dynasty: '宋辽金', query: '米芾' }).length, 1);
});

check('searchVols：不修改原数组', () => {
  const snapshot = JSON.stringify(VOLS);
  searchVols(VOLS, { query: '兰亭' });
  assert.equal(JSON.stringify(VOLS), snapshot);
});

const AUTHORS = [
  ['魏晋南北朝', '王羲之', 'wang-xi-zhi', 132],
  ['宋辽金', '米芾', 'mi-fu', 73],
  ['元', '赵孟頫', 'zhao-meng-fu', 186],
];

check('searchAuthors：按名字/朝代匹配，空查询返回全部', () => {
  assert.equal(searchAuthors(AUTHORS, '').length, 3);
  assert.equal(searchAuthors(AUTHORS, '王').length, 1);
  assert.equal(searchAuthors(AUTHORS, '赵孟')[0][2], 'zhao-meng-fu');
  assert.equal(searchAuthors(AUTHORS, '元').length, 1);
  assert.equal(searchAuthors(AUTHORS, '不存在').length, 0);
  assert.deepEqual(searchAuthors(null, '王'), []);
});

check('buildPages：按页数造页列表，文件名两位补零', () => {
  const pages = buildPages('v903732', 3);
  assert.equal(pages.length, 3);
  assert.equal(pages[0].img, 'p01.jpg');
  assert.equal(pages[2].img, 'p03.jpg');
  assert.equal(buildPages('v1', 0).length, 0);
  assert.equal(buildPages('v1', null).length, 0);
  assert.equal(buildPages('v1', -5).length, 0);
  // 882 页的大册页仍从 p01.jpg 起，第 100 页是 p100.jpg
  const big = buildPages('v901190', 882);
  assert.equal(big.length, 882);
  assert.equal(big[0].img, 'p01.jpg');
  assert.equal(big[99].img, 'p100.jpg');
  assert.equal(big[881].img, 'p882.jpg');
  // 异常大的页数要截断，避免造出天文数字的数组
  assert.equal(buildPages('v1', 999999).length, 2000);
});

/* ---------------- 作品名解析 ---------------- */
{
  const roster = new Map([
    ['米芾', new Set(['宋辽金'])],
    ['王羲之', new Set(['魏晋南北朝'])],
    ['张雨', new Set(['元'])],
    ['佚名', new Set(['先秦', '秦汉', '隋唐'])],
    ['八大山人', new Set(['清'])],
  ]);
  const dynasties = [
    '先秦',
    '秦汉',
    '魏晋南北朝',
    '隋唐',
    '五代十国',
    '宋辽金',
    '元',
    '明',
    '清',
    '近现代',
    '日本',
    '朝鲜',
  ];
  const ctx = { dynasties, authors: roster };

  check('canonicalDynasty：具体朝代归一化到站点分组', () => {
    assert.equal(canonicalDynasty('北宋'), '宋辽金');
    assert.equal(canonicalDynasty('东魏'), '魏晋南北朝');
    assert.equal(canonicalDynasty('初唐'), '隋唐');
    assert.equal(canonicalDynasty('当代'), '近现代');
    assert.equal(canonicalDynasty('清'), '清');
    assert.equal(canonicalDynasty('渤海藏真帖'), '');
    assert.equal(canonicalDynasty(''), '');
    assert.equal(canonicalDynasty(null), '');
  });

  check('parseVolName：标准三段式', () => {
    const r = parseVolName('北宋 米芾 行书多景楼诗册', ctx);
    assert.equal(r.dynasty, '宋辽金');
    assert.equal(r.author, '米芾');
    assert.equal(r.title, '行书多景楼诗册');
  });

  check('parseVolName：两段式靠书家名录反查朝代', () => {
    const r = parseVolName('张雨 自书杂诗册', ctx);
    assert.equal(r.dynasty, '元');
    assert.equal(r.author, '张雨');
    assert.equal(r.title, '自书杂诗册');
  });

  check('parseVolName：同名书家跨朝代时朝代留空', () => {
    const r = parseVolName('佚名 淳化阁帖册', ctx);
    assert.equal(r.dynasty, '');
    assert.equal(r.author, '佚名');
    assert.equal(r.title, '淳化阁帖册');
  });

  check('parseVolName：首段是帖名时整条当标题', () => {
    const r = parseVolName('渤海藏真帖 第八册 赵孟頫再和杨公济梅花十绝（明刻本）', ctx);
    assert.equal(r.dynasty, '');
    assert.equal(r.author, '');
    assert.ok(r.title.startsWith('渤海藏真帖'));
  });

  check('parseVolName：只有朝代没有书家', () => {
    const r = parseVolName('东魏 元显墓志铭（淮南僖王墓志·民国拓本）', ctx);
    assert.equal(r.dynasty, '魏晋南北朝');
    assert.equal(r.author, '');
    assert.equal(r.title, '元显墓志铭（淮南僖王墓志·民国拓本）');
  });

  check('parseVolName：名录里查不到的书家仍按位置收下', () => {
    // 「朱耷」在名录里记作「八大山人」，但对不上时也不能丢
    const r = parseVolName('清 朱耷 杜诗册', ctx);
    assert.equal(r.dynasty, '清');
    assert.equal(r.author, '朱耷');
    assert.equal(r.title, '杜诗册');
  });

  check('parseVolName：无空格的粘连标题可拆出朝代与书家', () => {
    const r = parseVolName('晋王羲之定武兰亭序墨拓本册（徐崇立跋）', ctx);
    assert.equal(r.dynasty, '魏晋南北朝');
    assert.equal(r.author, '王羲之');
    assert.equal(r.title, '定武兰亭序墨拓本册（徐崇立跋）');
  });

  check('parseVolName：无空格但书家不在名录时不做猜测', () => {
    // 「元显儁」是北魏人，若只按「元」字切会错成元朝
    const r = parseVolName('元显儁墓志（放大本册）', ctx);
    assert.equal(r.dynasty, '');
    assert.equal(r.author, '');
    assert.equal(r.title, '元显儁墓志（放大本册）');
  });

  check('parseVolName：空/非法输入安全', () => {
    assert.equal(parseVolName('').title, '');
    assert.equal(parseVolName(null).title, '');
    assert.equal(parseVolName(undefined).author, '');
    // 没有 context 时，两段式无法反查朝代 → 整条当标题
    assert.equal(parseVolName('张雨 自书杂诗册').author, '');
    assert.equal(parseVolName('张雨 自书杂诗册').dynasty, '');
    // 但首段是规范朝代时位置可靠，照常按三段式切
    assert.equal(parseVolName('北宋 米芾 多景楼诗册').author, '米芾');
  });
}

/* ---------------- 繁简归一化 ---------------- */

check('normalizeForSearch：繁体转简体、去空白、小写', () => {
  assert.equal(normalizeForSearch('晉 王獻之 相過帖'), '晋王献之相过帖');
  assert.equal(normalizeForSearch('  ABC def '), 'abcdef');
  assert.equal(normalizeForSearch('書蘭'), '书兰');
  assert.equal(normalizeForSearch(null), '');
});

check('searchVols：繁体作品名可用简体关键词命中', () => {
  const trad = [
    {
      id: 'v1',
      slug: 's1',
      name: '晉 王獻之 相過帖',
      dynasty: '魏晋南北朝',
      author: '王獻之',
      title: '相過帖',
      pages: 18,
    },
    {
      id: 'v2',
      slug: 's2',
      name: '宋 蘇軾 黃州寒食詩',
      dynasty: '宋辽金',
      author: '蘇軾',
      title: '黃州寒食詩',
      pages: 5,
    },
  ];
  assert.equal(searchVols(trad, { query: '王献之' })[0].id, 'v1');
  assert.equal(searchVols(trad, { query: '相过帖' })[0].id, 'v1');
  assert.equal(searchVols(trad, { query: '苏轼' })[0].id, 'v2');
  // 繁体关键词同样能命中
  assert.equal(searchVols(trad, { query: '蘇軾' })[0].id, 'v2');
  assert.equal(searchVols(trad, { query: '王 献 之' }).length, 1);
});

check('searchAuthors：繁体书家名可用简体命中', () => {
  const authors = [
    ['魏晋南北朝', '王獻之', 'wang-xian-zhi', 28],
    ['宋辽金', '蘇軾', 'su-shi', 77],
  ];
  assert.equal(searchAuthors(authors, '王献之')[0][2], 'wang-xian-zhi');
  assert.equal(searchAuthors(authors, '苏轼')[0][2], 'su-shi');
  assert.equal(searchAuthors(authors, '蘇軾')[0][2], 'su-shi');
});

check('clampPages：非法输入不抛错', () => {
  assert.deepEqual(clampPages(null, 30), { pages: [], total: 0, truncated: false });
  assert.equal(clampPages([1, 2, 3], 0).truncated, false);
});

/* ---------------- 真实样本（存在才跑） ---------------- */

const volSample = fixture('cnshufa-vol.html');
if (volSample) {
  check('真实样本：作品页解析', () => {
    const parsed = parseVolHtml(volSample);
    assert.ok(parsed && parsed.pages.length > 0);
    assert.match(parsed.id, /^v\d+$/);
    assert.match(parsed.pages[0].img, /^p\d+\.jpg$/);
  });
}

const authorSample = fixture('cnshufa-author.html');
if (authorSample) {
  check('真实样本：书家页册页列表', () => {
    const cards = parseAuthorVols(authorSample);
    assert.ok(cards.length > 0);
    cards.forEach((card) => {
      assert.match(card.id, /^v\d+$/);
      assert.ok(card.name.length > 0);
      assert.ok(card.pages >= 1);
    });
  });
}

console.log(`\n${passed} passed`);
