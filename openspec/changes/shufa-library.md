# 字帖库选帖（集成 cnshufa.com 册页）

## 1. 背景与动机

原来的字帖来源只有两个：手机拍照 / 本地相册，以及公众号文章。
用户提出 cnshufa.com 有大量字帖（册页图录逐页图片），希望在 App 内直接选帖。

站点结构调研后确认它同时是「机会」和「陷阱」：

- **机会**：册页作品的每一页都有确定的图片地址（`/image/{volId}/p01.jpg`），
  只要拿到 `volId` + 页数，整册页图可以**离线**算出来，不必逐册抓页面。
- **陷阱**：图床 `imgs.cnshufa.com:8443` 有 **Referer 白名单**（无 Referer 直接 404，
  不是 403），且响应**没有 CORS 头**。浏览器里 `<img>` 直连必然拿不到图。

## 2. 数据源：三条路径互补

| 路径 | 来源 | 覆盖 | 联网 |
|---|---|---|---|
| **册页目录** | `/xingzhi/ceye.html` 第 33~51 页的 `vol-card` | 548 件 | 否（内置） |
| **按书家** | `/shufajia/{slug}.html` 的「册页作品」区 | 2671 位书家 | 是（一页 HTML） |
| **粘贴链接** | 任意 `/zuopin/{slug}.html` 的 `window.VOL` | 任意册页 | 是（一页 HTML） |

**为什么两条源都要**：册页形制页只收录 548 件，而书家页的「册页作品」区还有大量不在其中的册页
（王羲之 132 件、赵孟頫 186 件、董其昌 215 件）。两条源仅 **8 件重叠**，
只做其中一条会看到「零头」。

> 注意：`/xingzhi/ceye.html` 的**第 1~32 页是普通长卷**（`class="card"`），
> 第 33 页起才是 `vol-card` 册页。早期按「形制页」抽样时误判成「这个页面没有册页」。

## 3. 站点解析要点

### 页图地址规律（实测确定）

```
https://imgs.cnshufa.com:8443/image/{volId}/p{NN}.jpg        原图
https://imgs.cnshufa.com:8443/image/{volId}/thumb_p{NN}.jpg  480px 缩略
https://imgs.cnshufa.com:8443/image/{volId}/preview.jpg      封面 720×539
```

**序号固定 `padStart(2)`，超过 99 自然三位**，与总页数无关：

| 请求 | 结果 |
|---|---|
| `p01.jpg` / `p99.jpg` / `p100.jpg` / `p882.jpg` | 200 |
| `p1.jpg` / `p001.jpg` / `p883.jpg` | 404 |

早期实现按「总页数 > 99 就补三位」是**错的**，882 页的作品会全部 404。

### 作品页内联数据

```js
// 册页（逐页图片）
window.VOL = { id: "v905437", name: "...", pages: [{img:"p01.jpg", w:3055, h:2291}, ...] };
window.IMG_CDN = "https://imgs.cnshufa.com:8443";

// 长卷（整幅平铺，OpenSeadragon 瓦片）
window.PANO = { id: 144628, top_w: 50816, top_h: 3658, levels: [{lvl, w, h, cols, rows, pad}] };
```

长卷**明确不支持**：它的瓦片拼接需要按 `pad` 位数拼 canvas，且不是「一页一幅」的形态，
硬接会得到一堆错图。App 检测到 PANO 直接提示「这是长卷，暂不支持导入」。

### 作品名 → 朝代 / 书家 / 标题

作品名格式不统一，不能按空格硬切：

| 形态 | 例子 | 处理 |
|---|---|---|
| 三段式 | `清 弘历 拓本敬胜斋法帖` | 首段朝代 → 次段书家 → 余下标题 |
| 两段式 | `张雨 自书杂诗册` | 首段查书家名录反推朝代 |
| 合辑名 | `渤海藏真帖 第八册 …` | 整条当标题（不是书家） |
| 无空格粘连 | `晋王羲之定武兰亭序墨拓本册（徐崇立跋）` | 必须「朝代别名 + 名录内书家」同时命中才拆 |

最后一条是关键的**防误判**规则：`元显儁墓志（拓本册）` 以「元」开头，
若只匹配朝代别名会被误判成元朝 —— 元显儁实际是北魏人。
加「必须同时命中名录内书家」后，这类不会被拆。

朝代别名表覆盖站点实际使用的 22+ 种写法（北宋/南宋/东汉/东魏/辽/三国/初唐/当代…），
映射到站点自己的 13 个分组。修复后空朝代从 101/548 降到 20/548，
剩余都是真歧义（佚名跨朝代、合辑名）。

## 4. 网络层：两套环境两条路

```
Web（开发调试）  <img src="/shufa-img/image/...">  →  vite server.proxy 补 Referer
原生（正式形态）  CapacitorHttp + Referer: https://cnshufa.com/  →  base64  →  <img src>
```

- `vite.config.js` 新增两个代理：`/shufa-img` → `https://imgs.cnshufa.com:8443`、
  `/shufa` → `https://cnshufa.com`，都由代理补 `Referer`。
- `httpClient.js`：`fetchText` 支持自定义 `headers`，`fetchImageAsDataUrl` 支持自定义 `referer`，
  `toDevProxyUrl` 增加两个 cnshufa 域名映射并**导出**（`<img>` 场景要用）。

> **踩过的坑（重要）**：`ShufaImage` 最初在 Web 端直接把图床原地址给 `<img src>`，
> 绕过了代理。结果是**目录、搜索、导入全部正常，但所有封面空白**。
> 单元测试完全查不出来 —— 只有真浏览器里读 `img.naturalWidth` 才能发现。
> 这就是 `npm run test:e2e` 存在的原因。

## 5. 存储体积：导入时降采样

实测一本 30 页的册页：

| | 原始 | 降采样后 |
|---|---|---|
| 单页 | 5110×4088 / 3,095,653 B | 2400×1920 / 874,363 B |
| 30 页 | ~82 MB（base64 后 ~110 MB） | ~25 MB（base64 后 ~33 MB） |

不降采样的话几本字帖就吃光 IndexedDB 配额，解码时还会触发 iOS jetsam。
`downscale.js` 的策略：长边压到 **2400**、JPEG **0.9**。
**任何失败都原样返回** —— 降采样是优化，绝不能因为它失败就丢用户的图。

## 6. 内存纪律（沿用 v1.3.0 的约束）

- **册页详情页最多 882 个缩略图**（实测 2832 DOM 节点、11MB 堆、渲染 64ms）。
  原生端 `ShufaImage` 用 `IntersectionObserver`（`rootMargin: 200px`）懒取，
  模块级 LRU 上限 60 张 dataURL；Web 端直接走 URL，不占 JS 堆。
- **整本打开、按需下载**（v1.4.1）：书库只存页引用（`{source:'shufa', volId, img}`），
  打开哪页才下载哪页。882 页的《敬胜斋法帖》进书库是**零下载**，点开首页才取一张。
  - 已下载页写回 `pages`/`thumbs`，并补上 `hash`/`size`（切分缓存与练习记录靠 hash 寻址，
    未下载页没有 hash，这是必须回写的原因）
  - 同一页并发打开共用同一个 Promise（`pageResolver.js` 的 `inflight` Map）
  - **失败不缓存失败态**：重试必须真的重新请求
  - 页数上限放宽到 1000（云端本不占存储），本地导入仍是 30 页
- 下载仍是**串行单张**：下载 → 降采样 → 缩略图 → 写库，一次只驻留一张大图。

## 7. 测试

| 层 | 文件 | 覆盖 |
|---|---|---|
| 纯函数 | `scripts/test-cnshufa.mjs` | 40 项：VOL/PANO/vol-card 解析、页命名、简繁归一化、作品名拆分 |
| 纯函数 | `scripts/test-downscale.mjs` | 4 项：缩放尺寸、JPEG 质量、bitmap close、失败原样返回 |
| 纯函数 | `scripts/test-page-resolver.mjs` | 5 项：缓存命中不发请求、下载后回写 hash、并发去重、失败不缓存 |
| 真浏览器 | `scripts/test-shufa-e2e.mjs` | 11 项：封面经代理真实加载、繁体搜索、打开整本、按书家在线抓取、长卷拒绝 |

E2E 未并入 `npm test`（需要 dev server + Chrome + 外网），用 `npm run test:e2e` 单独跑，
启动方式见 `scripts/e2e/README.md`。依赖 cnshufa.com 页面在线的用例会先探测可达性，
不可达时打印 `SKIP`——站点抖动不该被误读成 App 回归（图片 CDN 与站点是两套，
实测过站点连不上而图片正常的时段）。

## 8. 已知限制

- **长卷不支持**（`window.PANO`），只支持册页（`window.VOL`）。
- 册页目录是**离线快照**（548 件），站点新增作品不会自动出现；
  重新生成：`node scripts/gen-shufa-catalog.mjs`（站点不可达时回落到
  `scripts/.cache/shufa/snapshot-*.json`）。
- 站内搜索需要图形验证码（`SCaptchaBoot`），未复用；搜索走本地 548 条 + 简繁归一化。
- Web 生产构建没有代理，字帖库图片只在**原生**与**开发环境**可用
  （本项目的 Web 形态定位是开发调试，正式形态是 Capacitor）。
