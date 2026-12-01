/**
 * 整幅查看器的真浏览器手动验证
 *
 * 为什么不进 npm test：需要 dev server + Chrome（CDP 9222）+ 已导入的字帖，
 * 属于手动/本地验证脚本。几何计算本身由 scripts/test-free-zoom.mjs 覆盖。
 *
 * 用法：
 *   npm run dev
 *   "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new \
 *     --remote-debugging-port=9222 --no-sandbox --no-first-run --disable-gpu \
 *     --user-data-dir=/tmp/chrome-shufa about:blank
 *   node scripts/manual-viewer.mjs
 */
import { newPage } from './cdp.mjs';

const APP_URL = process.env.APP_URL || 'http://localhost:5173/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const page = await newPage(APP_URL);
await page.waitFor(() => document.querySelector('.poster-card, .library-empty'), 15000);

// 打开第一本已有字帖：卡片本身是 <article>，真正可点的是里面的封面按钮
const opened = await page.evaluate(() => {
  const card = document.querySelector('.poster-card');
  if (!card) return { ok: false, reason: '书库里没有字帖' };
  const target = card.querySelector('.poster-card__media') || card;
  target.click();
  return { ok: true, title: card.querySelector('.poster-card__name')?.textContent || '' };
});
if (!opened.ok) {
  console.log(`FAIL  打开字帖：${opened.reason}`);
  await page.close();
  process.exit(1);
}
console.log(`PASS  打开字帖《${opened.title}》`);
await page.waitFor(() => document.querySelector('.stage-image'), 20000);
await sleep(600);

// 顶栏入口
const hasEntry = await page.evaluate(() =>
  Boolean(document.querySelector('[aria-label="整幅查看"]')),
);
console.log(`${hasEntry ? 'PASS' : 'FAIL'}  顶栏有「整幅查看」入口`);
await page.evaluate(() => document.querySelector('[aria-label="整幅查看"]').click());
await page.waitFor(() => document.querySelector('.viewer__stage'), 8000);
await sleep(500);

const fit = await page.evaluate(() => {
  const img = document.querySelector('.viewer__image');
  const stage = document.querySelector('.viewer__stage');
  const rect = img.getBoundingClientRect();
  const stageRect = stage.getBoundingClientRect();
  return {
    percent: document.querySelector('.viewer__percent').textContent,
    transform: getComputedStyle(img).transform,
    imgW: Math.round(rect.width),
    imgH: Math.round(rect.height),
    stageW: Math.round(stageRect.width),
    stageH: Math.round(stageRect.height),
    natural: `${img.naturalWidth}x${img.naturalHeight}`,
  };
});
console.log(
  `INFO  整幅 ${fit.percent} / 图 ${fit.imgW}×${fit.imgH} / 舞台 ${fit.stageW}×${fit.stageH} / 原图 ${fit.natural}`,
);

const contained = fit.imgW <= fit.stageW + 1 && fit.imgH <= fit.stageH + 1;
console.log(`${contained ? 'PASS' : 'FAIL'}  整幅时图片被约束在舞台内`);

// 放大三次
for (let i = 0; i < 3; i += 1) {
  await page.evaluate(() => document.querySelector('[aria-label="放大"]').click());
  await sleep(120);
}
const zoomed = await page.evaluate(() => ({
  percent: document.querySelector('.viewer__percent').textContent,
  scale: new DOMMatrix(getComputedStyle(document.querySelector('.viewer__image')).transform).a,
}));
console.log(`INFO  放大三次后 ${zoomed.percent}`);

// 鼠标拖动：位移必须真的变化（这是之前 content=0 时失效的地方）
const before = await page.evaluate(() => {
  const m = new DOMMatrix(getComputedStyle(document.querySelector('.viewer__image')).transform);
  const stage = document.querySelector('.viewer__stage').getBoundingClientRect();
  return {
    x: Math.round(m.e),
    y: Math.round(m.f),
    cx: Math.round(stage.left + stage.width / 2),
    cy: Math.round(stage.top + stage.height / 2),
  };
});
await page.send('Input.dispatchMouseEvent', {
  type: 'mousePressed',
  x: before.cx,
  y: before.cy,
  button: 'left',
  clickCount: 1,
});
for (let i = 1; i <= 8; i += 1) {
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: before.cx - i * 10,
    y: before.cy - i * 8,
    button: 'left',
  });
  await sleep(16);
}
await page.send('Input.dispatchMouseEvent', {
  type: 'mouseReleased',
  x: before.cx - 80,
  y: before.cy - 64,
  button: 'left',
  clickCount: 1,
});
await sleep(250);
const after = await page.evaluate(() => {
  const m = new DOMMatrix(getComputedStyle(document.querySelector('.viewer__image')).transform);
  return { x: Math.round(m.e), y: Math.round(m.f) };
});
const moved = Math.abs(after.x - before.x) > 10 || Math.abs(after.y - before.y) > 10;
console.log(
  `${moved ? 'PASS' : 'FAIL'}  放大后拖动生效 (${before.x},${before.y}) → (${after.x},${after.y})`,
);

// 拖动不能露底：图片左边缘不得进入舞台内
const noGap = await page.evaluate(() => {
  const img = document.querySelector('.viewer__image').getBoundingClientRect();
  const stage = document.querySelector('.viewer__stage').getBoundingClientRect();
  const horizontalOverflow = img.width > stage.width;
  const verticalOverflow = img.height > stage.height;
  return {
    okLeft: !horizontalOverflow || img.left <= stage.left + 1,
    okRight: !horizontalOverflow || img.right >= stage.right - 1,
    okTop: !verticalOverflow || img.top <= stage.top + 1,
    okBottom: !verticalOverflow || img.bottom >= stage.bottom - 1,
  };
});
console.log(
  `${Object.values(noGap).every(Boolean) ? 'PASS' : 'FAIL'}  拖到边界不露底色 ${JSON.stringify(noGap)}`,
);

// 复原
await page.evaluate(() => document.querySelector('[aria-label="看整幅"]').click());
await sleep(300);
const reset = await page.evaluate(() => document.querySelector('.viewer__percent').textContent);
console.log(`${reset === '100%' ? 'PASS' : 'FAIL'}  「看整幅」回到 100%（实际 ${reset}）`);

// 双击放大
await page.evaluate(() => {
  const stage = document.querySelector('.viewer__stage');
  const rect = stage.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  for (let i = 0; i < 2; i += 1) {
    stage.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, bubbles: true }));
  }
});
await sleep(300);
const dbl = await page.evaluate(() => document.querySelector('.viewer__percent').textContent);
console.log(`${dbl === '250%' ? 'PASS' : 'FAIL'}  双击放大到 250%（实际 ${dbl}）`);

// 退出
await page.evaluate(() => document.querySelector('[aria-label="退出查看"]').click());
await sleep(300);
const back = await page.evaluate(() => ({
  gone: !document.querySelector('.viewer'),
  stageBack: Boolean(document.querySelector('.stage-image')),
}));
console.log(`${back.gone && back.stageBack ? 'PASS' : 'FAIL'}  退出后回到临摹页`);

await page.evaluate(() => document.querySelector('[aria-label="整幅查看"]').click());
await page.waitFor(() => document.querySelector('.viewer__stage'), 8000);
await sleep(400);
await page.screenshot('/tmp/viewer-fit-fixed.png');
await page.evaluate(() => document.querySelector('[aria-label="放大"]').click());
await sleep(200);
await page.evaluate(() => document.querySelector('[aria-label="放大"]').click());
await sleep(400);
await page.screenshot('/tmp/viewer-zoomed-fixed.png');
console.log('INFO  截图 /tmp/viewer-fit-fixed.png /tmp/viewer-zoomed-fixed.png');

await page.close();
