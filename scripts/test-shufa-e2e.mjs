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
const check = async (name, fn) => {
  await fn();
  checks += 1;
  console.log(`PASS  ${name}`);
};

const page = await newPage(APP_URL);

const setInput = (selector, value) => page.evaluate((sel, val) => {
  const input = document.querySelector(sel);
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, val);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}, selector, value);

const clickText = (text) => page.evaluate((t) => {
  const btn = [...document.querySelectorAll('button')].find((b) => b.innerText.includes(t));
  if (!btn) return false;
  btn.click();
  return true;
}, text);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  await page.waitFor(() => !!document.querySelector('.empty-state, .poster-card'), { label: '字帖库首屏' });

  await check('字帖库入口能打开字帖库', async () => {
    assert.equal(await clickText('从字帖库选帖'), true);
    await page.waitFor(() => !!document.querySelector('.shufa-grid'), { label: '册页网格' });
  });

  await check('内置册页目录可离线渲染', async () => {
    const stat = await page.evaluate(() => ({
      count: document.querySelector('.shufa-count')?.innerText,
      cards: document.querySelectorAll('.shufa-card').length
    }));
    assert.match(stat.count, /共 \d+ 件册页/);
    assert.ok(stat.cards > 0, '应有册页卡片');
  });

  await check('封面图经 /shufa-img 代理真实加载（Referer 白名单）', async () => {
    await sleep(3500);
    const covers = await page.evaluate(() =>
      [...document.querySelectorAll('.shufa-card__cover img')].slice(0, 6).map((img) => ({
        src: img.currentSrc || img.src,
        w: img.naturalWidth
      }))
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
      [...document.querySelectorAll('.shufa-card__name')].map((n) => n.innerText)
    );
    assert.ok(names.length > 0, '繁体搜索应有结果');
    assert.ok(names.some((n) => n.includes('兰亭')), `应命中简体「兰亭」，实际 ${names.slice(0, 3)}`);
  });

  await check('朝代筛选可用', async () => {
    await setInput('.sheet__body input', '');
    await sleep(200);
    await clickText('隋唐');
    await sleep(400);
    const count = await page.evaluate(() => document.querySelector('.shufa-count')?.innerText);
    assert.match(count, /共 \d+ 件册页/);
  });

  await check('打开作品能看到页缩略图与默认选中', async () => {
    // 先清掉朝代筛选，否则「曹全碑」（东汉）会被隋唐筛选过滤掉
    await clickText('全部');
    await setInput('.sheet__body input', '曹全碑');
    await sleep(400);
    await page.waitFor(() => !!document.querySelector('.shufa-card'), { label: '曹全碑结果' });
    await page.evaluate(() => document.querySelector('.shufa-card').click());
    await page.waitFor(() => !!document.querySelector('.sheet__footer .btn--primary'), { label: '作品详情' });
    await sleep(2500);
    const detail = await page.evaluate(() => ({
      thumbs: document.querySelectorAll('.import-thumb').length,
      selected: document.querySelectorAll('.import-thumb--selected').length,
      imgWidths: [...document.querySelectorAll('.import-thumb img')].slice(0, 3).map((i) => i.naturalWidth),
      btn: document.querySelector('.sheet__footer .btn--primary').innerText
    }));
    assert.ok(detail.thumbs > 0, '应有页缩略图');
    assert.ok(detail.selected > 0, '应默认选中页');
    assert.ok(detail.selected <= 30, `默认选中不能超过单本上限，实际 ${detail.selected}`);
    assert.ok(detail.imgWidths.every((w) => w > 0), '页缩略图必须真实加载');
    assert.match(detail.btn, /导入 \d+ 页/);
  });

  await check('页数超上限时给出提示', async () => {
    const warn = await page.evaluate(() => document.querySelector('.shufa-warn')?.innerText || '');
    assert.match(warn, /单本上限 30 页/);
  });

  await check('按书家：在线抓取书家页「册页作品」', async () => {
    await page.evaluate(() => document.querySelector('.sheet__header .icon-btn').click()); // 返回列表
    await page.waitFor(() => !!document.querySelector('.shufa-tabs'), { label: '返回列表' });
    await clickText('按书家');
    await page.waitFor(() => !!document.querySelector('.shufa-authors'), { label: '书家列表' });
    await setInput('.sheet__body input', '王羲之');
    await sleep(400);
    await page.evaluate(() => {
      const target = [...document.querySelectorAll('.shufa-author')].find((a) => a.innerText.includes('王羲之'));
      target.click();
    });
    await page.waitFor(
      () => !document.querySelector('.shufa-authors') && document.querySelectorAll('.shufa-card').length > 0,
      { label: '书家册页', timeout: 60000 }
    );
    const cards = await page.evaluate(() => document.querySelectorAll('.shufa-card').length);
    assert.ok(cards > 50, `王羲之应有大量册页，实际 ${cards}`);
  });

  await check('粘贴链接：未知作品走在线解析 window.VOL', async () => {
    await clickText('粘贴链接');
    await page.waitFor(() => !!document.querySelector('.sheet__body input'), { label: '链接输入框' });
    await setInput('.sheet__body input', 'https://cnshufa.com/zuopin/bei-song-mi-fu-xing-shu-duo-jing-lou-shi-ce.html');
    await sleep(300);
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => /打开|载入|读取/.test(b.innerText) && !b.classList.contains('shufa-tab'));
      btn.click();
    });
    await page.waitFor(() => !!document.querySelector('.sheet__footer .btn--primary'), { label: '链接作品详情', timeout: 60000 });
    const detail = await page.evaluate(() => ({
      title: document.querySelector('.sheet__title')?.innerText,
      meta: document.querySelector('.shufa-detail-meta')?.innerText
    }));
    assert.match(detail.title, /米芾/);
    assert.match(detail.meta, /共 32 页/);
  });

  await check('长卷（PANO）明确拒绝而不是给错图', async () => {
    await page.evaluate(() => document.querySelector('.sheet__header .icon-btn').click());
    await page.waitFor(() => !!document.querySelector('.shufa-tabs'), { label: '返回' });
    await clickText('粘贴链接');
    await page.waitFor(() => !!document.querySelector('.sheet__body input'), { label: '链接输入框' });
    await setInput('.sheet__body input', 'https://cnshufa.com/zuopin/song-mi-fu-xing-shu-duo-jing-lou-shi-ce-31x430-2.html');
    await sleep(300);
    await page.evaluate(() => {
      const btn = [...document.querySelectorAll('button')].find((b) => /打开|载入|读取/.test(b.innerText) && !b.classList.contains('shufa-tab'));
      btn.click();
    });
    await sleep(8000);
    const body = await page.evaluate(() => document.querySelector('.sheet__body')?.innerText || '');
    assert.match(body, /长卷/);
    assert.match(body, /暂不支持导入/);
  });
} finally {
  await page.close();
}

console.log(`\n${checks} passed`);
