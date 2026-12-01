/**
 * 字帖库（cnshufa.com）的浏览器端 E2E
 *
 * 前置：`npm run dev` 已在 5173 起好；Chrome 以 CDP 模式启动（见 scripts/e2e/README.md）
 * 跑法：node scripts/test-shufa-e2e.mjs
 *
 * 为什么要真浏览器：封面/页图都经过 vite 代理 /shufa-img，且图床有 Referer 白名单。
 * 这类问题只有真跑一遍 <img> 的 naturalWidth 才看得出来（曾出现「全部封面空白」的 bug）。
 */
import assert from 'node:assert/strict';
import { newPage } from './cdp.mjs';

const APP_URL = process.env.APP_URL || 'http://localhost:5173/';

let checks = 0;
let skipped = 0;
const check = async (name, fn) => {
  await fn();
  checks += 1;
  console.log(`PASS  ${name}`);
};

/**
 * 需要 cnshufa.com 页面在线才能跑的用例。
 *
 * 站点本身时常不可达（实测过整段时间连不上，图片 CDN 却正常），
 * 这时应该明确跳过并说明原因，而不是让整轮 E2E 红掉——
 * 否则一个外部站点的抖动会被误读成 App 的回归。
 */
const checkOnline = async (name, fn) => {
  if (!siteOnline) {
    skipped += 1;
    console.log(`SKIP  ${name}（cnshufa.com 页面当前不可达）`);
    return;
  }
  await check(name, fn);
};

/** 探测站点页面是否可达（图片 CDN 与站点是两套，必须分别探） */
const probeSite = async () => {
  try {
    const response = await fetch('http://localhost:5173/shufa/', {
      signal: AbortSignal.timeout(8000),
    });
    return response.ok;
  } catch {
    return false;
  }
};

const page = await newPage(APP_URL);

/* ---------- 起跑前清空本机状态 ----------
 * Chrome 调试实例的 localStorage / IndexedDB 是持久的：上一轮测试留下的
 * 字帖会让首页从空态（含「从字帖库选帖」按钮）变成字帖网格，套件直接挂。
 * 先删库清存储再刷新，保证每轮都从同一初始状态跑。
 */
await page.evaluate(
  () =>
    new Promise((resolve) => {
      localStorage.clear();
      const req = indexedDB.deleteDatabase('calligraphyImages');
      req.onsuccess = req.onerror = req.onblocked = () => resolve(true);
    }),
);
await page.evaluate(() => location.reload());

const setInput = (selector, value) =>
  page.evaluate(
    (sel, val) => {
      const input = document.querySelector(sel);
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value',
      ).set;
      setter.call(input, val);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    },
    selector,
    value,
  );

const clickText = (text) =>
  page.evaluate((t) => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes(t));
    if (!btn) return false;
    btn.click();
    return true;
  }, text);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const siteOnline = await probeSite();
if (!siteOnline) {
  console.log('注意：cnshufa.com 页面不可达，依赖在线抓取的用例会跳过\n');
}

try {
  await page.waitFor(() => !!document.querySelector('.empty-state, .poster-card'), {
    label: '字帖库首屏',
  });

  await check('字帖库入口能打开字帖库', async () => {
    assert.equal(await clickText('从字帖库选帖'), true);
    await page.waitFor(() => !!document.querySelector('.shufa-grid'), { label: '册页网格' });
  });

  await check('内置册页目录可离线渲染', async () => {
    const stat = await page.evaluate(() => ({
      count: document.querySelector('.shufa-count')?.innerText,
      cards: document.querySelectorAll('.shufa-card').length,
    }));
    assert.match(stat.count, /共 \d+ 件册页/);
    assert.ok(stat.cards > 0, '应有册页卡片');
  });

  await check('封面图经 /shufa-img 代理真实加载（Referer 白名单）', async () => {
    await sleep(3500);
    const covers = await page.evaluate(() =>
      [...document.querySelectorAll('.shufa-card__cover img')].slice(0, 6).map((img) => ({
        src: img.currentSrc || img.src,
        w: img.naturalWidth,
      })),
    );
    assert.ok(covers.length > 0, '应渲染封面');
    for (const cover of covers) {
      assert.ok(cover.src.includes('/shufa-img/'), `封面必须走代理，实际 ${cover.src}`);
      assert.ok(cover.w > 0, `封面必须加载出像素，实际 ${cover.w}`);
    }
  });

  await check('繁体关键词能搜到简体标题（简繁归一化）', async () => {
    await setInput('.sheet__body input', '蘭亭');
    await sleep(400);
    const names = await page.evaluate(() =>
      [...document.querySelectorAll('.shufa-card__name')].map((n) => n.innerText),
    );
    assert.ok(names.length > 0, '繁体搜索应有结果');
    assert.ok(
      names.some((n) => n.includes('兰亭')),
      `应命中简体「兰亭」，实际 ${names.slice(0, 3)}`,
    );
  });

  await check('朝代筛选可用', async () => {
    await setInput('.sheet__body input', '');
    await sleep(200);
    await clickText('隋唐');
    await sleep(400);
    const count = await page.evaluate(() => document.querySelector('.shufa-count')?.innerText);
    assert.match(count, /共 \d+ 件册页/);
  });

  await check('打开作品能看到页缩略图（不再要求勾选）', async () => {
    // 先清掉朝代筛选，否则「曹全碑」（东汉）会被隋唐筛选过滤掉
    await clickText('全部');
    await setInput('.sheet__body input', '曹全碑');
    await sleep(400);
    await page.waitFor(() => !!document.querySelector('.shufa-card'), { label: '曹全碑结果' });
    await page.evaluate(() => document.querySelector('.shufa-card').click());
    await page.waitFor(() => !!document.querySelector('.sheet__footer .btn--primary'), {
      label: '作品详情',
    });
    // 页缩略图是并发下载的，固定 sleep 在机器忙时会不够；等前几张真的出像素再断言
    await page.waitFor(
      () => {
        const imgs = [...document.querySelectorAll('.import-thumb img')].slice(0, 3);
        return imgs.length >= 3 && imgs.every((img) => img.naturalWidth > 0);
      },
      { label: '页缩略图加载', timeout: 30000 },
    );
    const detail = await page.evaluate(() => ({
      thumbs: document.querySelectorAll('.import-thumb').length,
      selected: document.querySelectorAll('.import-thumb--selected').length,
      imgWidths: [...document.querySelectorAll('.import-thumb img')]
        .slice(0, 3)
        .map((i) => i.naturalWidth),
      btn: document.querySelector('.sheet__footer .btn--primary').innerText,
    }));
    assert.ok(detail.thumbs > 0, '应有页缩略图');
    assert.equal(detail.selected, 0, '改为整本打开后不该再有勾选态');
    assert.ok(
      detail.imgWidths.every((w) => w > 0),
      '页缩略图必须真实加载',
    );
    assert.match(detail.btn, /打开整本（\d+ 页）/);
  });

  await check('详情页说明按需下载，不再提示单本上限', async () => {
    const meta = await page.evaluate(
      () => document.querySelector('.shufa-detail-meta')?.innerText || '',
    );
    assert.match(meta, /按需下载/);
    assert.ok(!/单本上限/.test(meta), '整本打开后不该再出现页数上限提示');
  });

  await check('详情页「返回」回到册页网格而不是白屏（回归：selected 已删）', async () => {
    // v1.4.1 删掉 selected state 时漏删了这里的 setSelected(new Set())，
    // 点「返回」会 ReferenceError 且没有 ErrorBoundary，整棵树白屏。
    await page.evaluate(() => {
      const back = document.querySelector('.sheet__header button[aria-label="返回"]');
      if (!back) throw new Error('详情页头部应存在「返回」按钮');
      back.click();
    });
    await page.waitFor(() => !!document.querySelector('.shufa-grid'), { label: '返回后册页网格' });
    const title = await page.evaluate(() => document.querySelector('.sheet__title')?.innerText);
    assert.equal(title, '字帖库');
  });

  await check('打开整本：进入临摹页并只下载首页', async () => {
    // 上一项点了「返回」，重新进详情再整本打开
    await page.evaluate(() => document.querySelector('.shufa-card').click());
    await page.waitFor(() => !!document.querySelector('.sheet__footer .btn--primary'), {
      label: '重新进入作品详情',
    });
    await page.evaluate(() => document.querySelector('.sheet__footer .btn--primary').click());
    await page.waitFor(() => !!document.querySelector('.album-pages__label'), {
      label: '临摹页',
      timeout: 60000,
    });
    await sleep(1200);
    const state = await page.evaluate(() => {
      const label = document.querySelector('.album-pages__label')?.innerText || '';
      const img = document.querySelector('.stage-image');
      return {
        label,
        strip: document.querySelectorAll('.recent-strip__item').length,
        remote: document.querySelectorAll('.recent-strip__remote').length,
        hasFullImage: Boolean(img && img.src.startsWith('data:image/')),
      };
    });
    assert.match(state.label, /第 1 \/ \d+ 页/, '应停在第一页');
    assert.ok(state.strip > 1, '分页条应列出全部页');
    assert.ok(state.hasFullImage, '首页应当已下载并显示');
  });

  await check('按书家：默认展示 60 位名家而不是名录原始顺序', async () => {
    // 上一项已进临摹页，先退回书库
    await page.evaluate(() => {
      const back = document.querySelector(
        '.practice-header__back, .icon-btn, button[aria-label="返回"]',
      );
      if (back) back.click();
    });
    await sleep(600);
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) =>
        b.textContent.includes('从字帖库选帖'),
      );
      if (btn) btn.click();
    });
    await page.waitFor(() => !!document.querySelector('.shufa-tabs'), { label: '选帖面板' });
    await clickText('按书家');
    await page.waitFor(() => !!document.querySelector('.shufa-authors'), { label: '书家列表' });
    const list = await page.evaluate(() => {
      const items = [...document.querySelectorAll('.shufa-author')];
      return {
        count: items.length,
        names: items.map((el) => el.querySelector('.shufa-author__name')?.textContent || ''),
        countText: document.querySelector('.shufa-count')?.innerText || '',
      };
    });
    assert.equal(list.count, 60, `默认应列 60 位，实际 ${list.count}`);
    assert.match(list.countText, /精选/, '文案应说明这是精选名单');
    // 名录原始顺序里排最前的冷门人物与「佚名」不能再出现
    ['天球', '之芑', '仇绋', '堂溪协', '朱登', '佚名'].forEach((name) => {
      assert.ok(!list.names.includes(name), `不该出现 ${name}`);
    });
    // 必学名家必须在列表里
    ['王羲之', '颜真卿', '欧阳询', '苏轼', '米芾', '赵孟頫', '董其昌'].forEach((name) => {
      assert.ok(list.names.includes(name), `缺少 ${name}`);
    });
  });

  await check('按书家：搜索框仍能查到名单外的书家', async () => {
    await setInput('.sheet__body input', '欧阳通');
    await sleep(500);
    const names = await page.evaluate(() =>
      [...document.querySelectorAll('.shufa-author__name')].map((el) => el.textContent),
    );
    assert.ok(names.includes('欧阳通'), '搜索应能命中名单外的书家');
    // 清空后回到精选名单
    await setInput('.sheet__body input', '');
    await sleep(400);
    const back = await page.evaluate(() => document.querySelectorAll('.shufa-author').length);
    assert.equal(back, 60, '清空搜索应回到 60 位精选');
  });

  await checkOnline('按书家：在线抓取书家页「册页作品」', async () => {
    // 上一项已经进了临摹页，先退回字帖库再重新打开选帖面板
    await page.evaluate(() => {
      const back = document.querySelector(
        '.practice-header__back, .icon-btn, button[aria-label="返回"]',
      );
      if (back) back.click();
    });
    await sleep(600);
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) =>
        b.textContent.includes('从字帖库选帖'),
      );
      if (btn) btn.click();
    });
    await page.waitFor(() => !!document.querySelector('.shufa-tabs'), { label: '选帖面板' });
    await clickText('按书家');
    await page.waitFor(() => !!document.querySelector('.shufa-authors'), { label: '书家列表' });
    await setInput('.sheet__body input', '王羲之');
    await sleep(400);
    await page.evaluate(() => {
      const target = [...document.querySelectorAll('.shufa-author')].find((a) =>
        a.innerText.includes('王羲之'),
      );
      target.click();
    });
    await page.waitFor(
      () =>
        !document.querySelector('.shufa-authors') &&
        document.querySelectorAll('.shufa-card').length > 0,
      { label: '书家册页', timeout: 60000 },
    );
    const cards = await page.evaluate(() => document.querySelectorAll('.shufa-card').length);
    assert.ok(cards > 50, `王羲之应有大量册页，实际 ${cards}`);
  });

  await checkOnline('粘贴链接：未知作品走在线解析 window.VOL', async () => {
    await clickText('粘贴链接');
    await page.waitFor(() => !!document.querySelector('.sheet__body input'), {
      label: '链接输入框',
    });
    await setInput(
      '.sheet__body input',
      'https://cnshufa.com/zuopin/bei-song-mi-fu-xing-shu-duo-jing-lou-shi-ce.html',
    );
    await sleep(300);
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find(
        (b) => /打开|载入|读取/.test(b.innerText) && !b.classList.contains('shufa-tab'),
      );
      btn.click();
    });
    await page.waitFor(() => !!document.querySelector('.sheet__footer .btn--primary'), {
      label: '链接作品详情',
      timeout: 60000,
    });
    const detail = await page.evaluate(() => ({
      title: document.querySelector('.sheet__title')?.innerText,
      meta: document.querySelector('.shufa-detail-meta')?.innerText,
    }));
    assert.match(detail.title, /米芾/);
    assert.match(detail.meta, /共 32 页/);
  });

  await checkOnline('长卷（PANO）明确拒绝而不是给错图', async () => {
    await page.evaluate(() => document.querySelector('.sheet__header .icon-btn').click());
    await page.waitFor(() => !!document.querySelector('.shufa-tabs'), { label: '返回' });
    await clickText('粘贴链接');
    await page.waitFor(() => !!document.querySelector('.sheet__body input'), {
      label: '链接输入框',
    });
    await setInput(
      '.sheet__body input',
      'https://cnshufa.com/zuopin/song-mi-fu-xing-shu-duo-jing-lou-shi-ce-31x430-2.html',
    );
    await sleep(300);
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find(
        (b) => /打开|载入|读取/.test(b.innerText) && !b.classList.contains('shufa-tab'),
      );
      btn.click();
    });
    await sleep(8000);
    const body = await page.evaluate(() => document.querySelector('.sheet__body')?.innerText || '');
    assert.match(body, /长卷/);
    assert.match(body, /暂不支持/);
  });
} finally {
  await page.close();
}

console.log(`\n${checks} passed${skipped > 0 ? `, ${skipped} skipped` : ''}`);
