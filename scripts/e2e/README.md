# 浏览器端 E2E（字帖库）

字帖库的封面与页图都经过 vite 代理 `/shufa-img`，而图床 `imgs.cnshufa.com:8443`
有 **Referer 白名单**：不带 `Referer: https://cnshufa.com/` 一律 404，且响应没有 CORS 头。

这类问题**单元测试查不出来**——曾经出现过「目录、搜索、导入全部正常，但所有封面空白」
的 bug，根因是 Web 端把图床原地址直接塞进 `<img src>` 绕过了代理。
只有真浏览器里读一次 `img.naturalWidth` 才能发现。

所以 `scripts/test-shufa-e2e.mjs` 用 CDP 驱动真 Chrome 跑一遍。

## 前置

1. **dev server**（代理在 vite 里，必须由 vite 提供）

   ```bash
   npm run dev     # http://localhost:5173
   ```

2. **Chrome 以 CDP 模式启动**

   ```bash
   "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
     --headless=new \
     --remote-debugging-port=9222 \
     --no-sandbox \
     --no-first-run \
     --disable-gpu \
     --user-data-dir=/tmp/chrome-shufa \
     about:blank
   ```

   > `--no-sandbox` 不能省。本机（沙箱环境）不带这个参数会直接
   > `sandbox initialization failed: Operation not permitted` 退出，
   > CDP 端口永远不会监听。

3. **跑**

   ```bash
   npm run test:e2e
   ```

   想换端口：`APP_URL=http://localhost:5174/ npm run test:e2e`。

   > 不能用 `npm run preview`（4173）：代理只配在 `server.proxy` 里，
   > 预览服务不带代理，封面会全 404。

## 为什么没并进 `npm test`

`npm test` 是纯 Node 单元测试，任何机器 `git clone` 后直接能跑。
这条 E2E 需要 dev server + Chrome + 外网（书家页与粘贴链接两条用例要在线抓 cnshufa.com），
依赖太重，单独一个命令按需跑。

## 覆盖的 10 条

| 检查 | 防的是什么 |
|---|---|
| 入口能打开字帖库 | App ↔ ShufaBrowser 的接线断掉 |
| 内置目录离线渲染 | 548 条目录数据丢失 / 解析坏了 |
| 封面经代理真实加载 | **Referer 白名单**：直连图床会 404，`naturalWidth` 为 0 |
| 繁体搜到简体 | 简繁归一化表（`SHUFA_T2S_PAIRS`）失效 |
| 朝代筛选 | 筛选逻辑与 chip 状态不同步 |
| 页缩略图 + 默认选中 | 页命名规律（`p01.jpg` 补零）错、默认选中超上限 |
| 超上限提示 | 43 页作品没提示「只选前 30 页」，用户以为能全导入 |
| 按书家在线抓取 | 书家页「册页作品」区解析坏掉（132 件王羲之） |
| 粘贴链接解析 | `window.VOL` 解析坏掉 |
| 长卷明确拒绝 | 长卷（`window.PANO`）被当成册页，导入一堆瓦片错图 |

## 调试技巧

- 脚本失败时会打印页面内异常；想看现场可临时加 `await page.screenshot('/tmp/x.png')`。
- `page.evaluate` 的返回值必须可 JSON 序列化。**返回 DOM 元素会报
  `Object reference chain is too long`**，`waitFor` 内部已强制转布尔，自己写时注意。
- Chrome 111+ 的 `/json/new` 只接受 `PUT`，`GET` 返回 405（`scripts/cdp.mjs` 已处理）。
