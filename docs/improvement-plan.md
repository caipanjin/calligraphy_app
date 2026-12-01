# 书法临摹助手 · 进一步改进规划

> 基于 v1.6.0（commit `7273cc2`）全量代码审查：`src/` 36 个文件 1.2 万行、15 个单测脚本 264 项、
> 13 项真浏览器 E2E、CI 三条流水线、git 历史。所有「文件:行号」均已核对到当前代码。

## 0. 现状一句话

核心链路（导入 → 投影切分 → 手动修框 → 逐字临摹 → 进度）已经成熟，切分算法迭代到 v13、
23 套真实图 golden 守护。**短板不在功能，而在四处**：

1. 已上线的崩溃与数据安全缺陷（P0，全部是小改动）
2. 「纯本地、无账号」却**没有任何备份/迁移手段** —— 换机即全丢（P1）
3. 工程基建空白：无 lint / 类型检查 / 组件测试，切分在主线程跑（P1）
4. 几个明确的产品空白：横排字帖、印章识别、拓片阅读舒适度（P2）

| 层面 | 现状 | 结论 |
|---|---|---|
| 主包体积 | 463 KB 单 chunk（gz 176 KB），其中 `shufaAuthors.js` 101 KB + `shufaCatalog.js` 122 KB 占 ~45%，且只在字帖库浏览页用 | 需拆分 |
| 切分耗时 | `buildInkMask` faint 掩码 1600×1200 约 1.6 s，在主线程 | 需 Worker |
| 原图存储 | base64 字符串存 IndexedDB（膨胀 33%，Chrome 可能再 ×2），已知 iOS jetsam | 需改 Blob |
| 健壮性 | 全项目 **0** 个 ErrorBoundary、**0** 个 AbortController、**0** 处 QuotaExceeded 处理、**0** 处 `onversionchange` | 需补 |
| 工具链 | Vite 4.5（已 EOL）、无 ESLint/Prettier/ts-check、测试是 15 个独立 node 脚本 | 需升级 |
| 仓库 | pack 168 MB（历史里提交过 node_modules）；`altstore/ipa/` 每版 +4.3 MB 永久增长，已 22 MB；`.opencode/` 9 个 AI 工具配置文件入库 | 需清理 |

---

## P0 · 本周 hotfix（v1.6.1）—— 线上缺陷与数据安全

每项都在 30 分钟内，建议合并成一个 patch 版本立刻发。

### P0-1 字帖库详情页点「返回」整个 App 白屏（已随 v1.4.1 ~ v1.6.0 发布）

- `src/components/ShufaBrowser.jsx:257` 调用 `setSelected(new Set())`，但 `selected` 这个 state
  在 v1.4.1「整本打开」（`ee60679`）时已删除，组件 `useState` 列表（L53-68）里没有它 → `ReferenceError`。
- 全项目无 ErrorBoundary → React 卸载整棵树 → 白屏，只能杀进程重开。
- 为什么测试没抓到：`scripts/test-shufa-e2e.mjs` 只断言「详情页应有缩略图 / 打开整本按钮」，从未点「返回」。
- **修法**：删掉 L257；E2E 补一步「详情 → 返回 → 目录仍可见」。

### P0-2 根部加 ErrorBoundary

- 一处 class 组件（`componentDidCatch` + `getDerivedStateFromError`），包在 `App.jsx` 最外层与
  `PracticeView` / `SegmentSheet` / `ShufaBrowser` 三个重组件外；错误页给「重新加载」「回到字帖库」两键，
  错误文本可复制（纯本地应用没有崩溃上报，用户得能手动反馈）。

### P0-3 「清空全部字帖」无二次确认，一键不可恢复

- `src/App.jsx:694-710` `handleClearAll` 直接 `clearAllAlbums + clearSegmentations + clearAllPractice`；
  `src/components/SettingsView.jsx:131` 的按钮 `onClick={onClearAll}` 直连。字帖、切分结果、**全部练习记录**一次清空。
- **修法**：抽 `<ConfirmDialog>`（项目里 `App.jsx:890-911`、`:913-938`、`SegmentSheet.jsx:1222-1240` 已有 3 份手写 modal，
  顺手合一），补 `role="dialog" aria-modal` + Escape 关闭 + 焦点陷阱；清空前文案明确写「练习记录也会一并删除」。

### P0-4 `writeSettings` 的 Promise 永不 resolve

- `src/utils/segmentCache.js:149` `return store;` —— `transaction` 变量实际是 IDBObjectStore，L155 `oncomplete` 挂在死属性上；
  且缺 `onabort`。同文件 L94-96 注释刚记录 `writeSegmentation` 修过一模一样的 bug，这里漏改。
- 调用方 `SegmentSheet.jsx:147` 没 await，所以 UI 不卡，但写失败完全无感知。
- **修法**：改 `return transaction`（与 L105 一致），补 `onabort`。

### P0-5 IndexedDB 错误全部静默吞掉

- `src/utils/practiceStore.js:42-106` 所有错误 `resolve(null)`；`segmentCache.js:53-61` catch 后返回 null。
- 全项目 0 处 `QuotaExceededError` 捕获（README 自己记录 30 页 base64 约 33 MB，20 本即触顶）、0 处 `onversionchange → db.close()`。
- **最低要求**：三处 `openDb` 加 `db.onversionchange = () => db.close()`；写路径单独捕获 quota 错误并 toast「存储已满，请删除部分字帖」。

---

## P1 · 1~2 个版本（v1.7.0）—— 纯本地应用的最大缺口

### P1-1 数据备份与恢复（新功能，优先级最高的产品项）

- 现状：无账号、无云、无导出。换机 / 卸载重装 / 浏览器清站点数据 = 字帖 + 切分 + 全部练习记录永久丢失。
  AltStore 覆盖安装同 bundle id 能保数据，但设备丢失就没办法。
- **方案**：设置页「导出备份」→ 把 `albums` / `pages` / `segmentations` / `segmentationSettings` / `practiceRecords` / `practiceDaily`
  打成一个 JSON（缩略图可由 pages 重生成，不导出）；原生用 Capacitor Share / Filesystem 存到「文件」App，Web 走 `<a download>`。
  「导入备份」按 `hash` / `id` 合并（不覆盖已有同名），带版本字段以便将来迁移。
- 顺手解决 README 已知限制里的「v4 → v5 清空重建」问题：有了备份文件，以后 schema 升级就可以大胆做。

### P1-2 原图改存 Blob 代替 base64

- `src/utils/albumStore.js:180/230/322` `{ id, albumId, dataUrl }` 以 base64 字符串存原图；
  `downscale.js:5` 注释自知「×4/3」。上游 `httpClient.js:151-159 arrayBufferToBase64` 与 L83-88 `readAsDataURL` 还各多一次大字符串拷贝。
- **方案**：IndexedDB 原生支持 Blob structured clone；读取后 `URL.createObjectURL` 给 `<img>`，用完 `revokeObjectURL`。
  需 schema v6 **增量迁移**（读出 base64 → `fetch(dataUrl).blob()` → 回写），不要再走清空重建。
- 这是 README「iOS 超大图仍可能触发内存终止」的最大杠杆，省 33%~50% 存储与两份字符串副本。

### P1-3 切分移到 Web Worker

- `segmentFromMasks` 已是纯函数（无 DOM，golden 夹具直接调用它），`buildInkMask` 留主线程。
  Vite 原生支持 `new Worker(new URL('../utils/segment.worker.js', import.meta.url), { type: 'module' })`，
  postMessage 传 `Uint8Array` 掩码（transferable，零拷贝）。
- 收益：打开字帖 / 重新切分 / 切换有格开关时 UI 不再卡 1~2 s，拖动分页条不掉帧。

### P1-4 IndexedDB 查询与事务正确性

- `practiceStore.js:109-124/127-144/170-200/290-315` 全部 `getAll()` 后在 JS 里 `.filter(record.imageHash === …)`，
  而键本来就是 `${hash}:${index}` / `YYYY-MM-DD` → 改 `IDBKeyRange.bound(hash + ':', hash + ':\uffff')`；
  `segmentCache.js:177-213` 同理可用 `store.delete(range)` 一次完成。
- `albumStore.js:155/172、288/319、331/337、367/370` 读-改-写跨两个事务（readonly 读 → 再开 readwrite 写），
  同一本字帖两页并发下载会 lost update 丢 hash → 把 get 放进同一个 readwrite 事务。
- `albumStore.js:112` 建表无任何索引，`pages.albumId` 是死字段 → 加索引，`deleteAlbum` 不再依赖专辑元数据里的 page id 列表。

### P1-5 网络层：超时 / 取消 / 错误分类

- `src/utils/httpClient.js:46/80` Web 路径 `fetch` 无 AbortController、无 timeout（`pageResolver.js:53` 传的 `timeoutMs=30000` 根本没用到）；
  `:67-69` `throw new Error('下载失败(status)')` 通用 Error，「微信限流」「没网」「403」无法区分。
- **方案**：`fetchWithTimeout(url, { signal, timeoutMs })` + `class FetchError extends Error { code: 'TIMEOUT'|'OFFLINE'|'HTTP'|'BLOCKED' }`；
  `pageResolver` 接 signal，离开字帖浏览页时取消在途请求；`:119` 的 `imgs.cnshufa.com` 匹配漏了 `img.cnshufa.com`（无 s）。

### P1-6 工程基建

| 项 | 做法 | 为什么现在做 |
|---|---|---|
| ESLint + `react-hooks` 插件 + Prettier | 配置 + CI 加一步 | 本次发现的「render body 里算 hash」「effect 每帧重挂」都是 hooks 规则直接报警的 |
| `// @ts-check` + JSDoc typedef | 先覆盖 `utils/boxEdit.js`、`segmentCache.js`、`albumStore.js`（`Box` / `Band` / `Album` / `Page` / `SegmentationResult`） | `PracticeView.jsx:323-324` 写回 `found.strategy` / `found.imageWidth` 但 `found` 从未含这两个字段——有类型就不会写出来 |
| vitest 收编 15 个 node 脚本 + React Testing Library | 渐进迁移，`npm test` 入口不变 | `setSelected` 和上面的字段拼错，RTL 一跑就出 |
| Vite 4 → 6 | `@vitejs/plugin-react` 同步升 | Vite 4 已停止维护；Vite 5+ 对 Worker / 代码分割支持更好 |
| React 18 → 19、Capacitor 6 → 7 | 后置到 P1 末 | Capacitor 7 要求 iOS 13+（现在已是 13.0）、Android SDK 35 |

### P1-7 主包拆分

- `ShufaBrowser.jsx:12-13` 静态 import 两份数据表，`featuredAuthors.js:19` 又静态 import 全表。
- **方案**：`const ShufaBrowser = React.lazy(() => import('./components/ShufaBrowser'))`；
  两份数据改 JSON 由 `import('../data/shufaCatalog.json')` 懒加载。Capacitor 本地场景收益主要是启动解析时间（~220 KB JS 不再在首屏解析）。

---

## P2 · 产品能力扩展（v1.8.0+，按价值排序）

### P2-1 横排字帖（真正的空白）

- `src/utils/segment.js:1563` `if (layout === 'vertical') { … }` **没有 else 分支**，横排只走 L1662 格线或 L1763 退化网格；
  与文件头 L8 和 L1548 的注释「横排：先按行切再按列切」矛盾。UI 侧 `SegmentSheet.jsx:70` 的 `layout` 已标注「不可切换」。
- 大量现代印刷字帖、硬笔字帖、横幅手卷都是横排。**方案**：补 else 分支（先行投影找行带 → 行内列投影找字带，与竖排对称，
  `measureGlyphHorizontally/Vertically` L662-787 两份同构代码正好抽成一个 `measureGlyph(axis)`）+ 2~3 套横排 golden 夹具 + UI 恢复版面切换。

### P2-2 印章 / 题款识别（基于颜色，不用模型）

- README 已知限制：`big-glyph-stroke-pitch` 两枚印章各占一框进了练习流；题款小字需手动「区域切分」。
- **方案**：彩色照片 / 扫描件里印章是红色 → 用 `R - max(G, B)` 做红度掩码，与墨迹掩码求交，命中比例高的框标 `type: 'seal'`：
  练习流（上一字/下一字、进度）跳过，字框编辑页半透明显示并可一键转正。完全符合项目「无模型」红线；
  灰度拓片不命中（红度≈0），行为不变。golden 夹具全部是位压缩掩码，需要同时存一张彩色缩略图才能测。

### P2-3 拓片阅读模式：反色 / 纸色滤镜

- 五套黑底大字拓片夹具说明拓片是主要来源之一，白字黑底长时间看吃力。
- **方案**：CSS `filter: invert(1) hue-rotate(180deg)` 一行 + 设置页开关（全局 / 按字帖记住），零算法风险。

### P2-4 首次引导（`openspec/changes/ui-redesign.md` 遗留项）

- 单字模式首次进入：半透明提示「双指缩放 · 左右滑动切字」，任意手势后消失；
  字框编辑页四个工具首次各提示一次。`localStorage` 记 `hasSeen`。

### P2-5 字帖排序 / 分组

- 卡片现在只能重命名（`Library.jsx`），加「最近练习 / 名称 / 朝代 / 导入时间」排序；云端字帖可按朝代分组。

### P2-6 iOS Share Extension

- README 已知限制：「用其他应用打开」列表可能不含本应用，微信筛选规则不透明。
- Capacitor 支持添加 Share Extension target：微信里「分享 → 书法临摹助手」直达 `App.jsx:190` 现有的 `handleIncomingUrl`。

### P2-7 PDF 字帖导入

- 下载的 PDF 字帖很常见。pdf.js 渲染成页图后走现有 `downscale → albumStore` 链路；按需加载 pdf.js（~300 KB）不进主包。

### P2-8 练习提醒 + 连续天数（可选）

- Capacitor LocalNotifications 每日固定时间提醒「今天还没临帖」；统计页加 streak。与「练到哪了」的核心理念一致。

---

## P3 · 代码健康（随功能迭代顺手做，不单开版本）

### 架构
- `App.jsx:74-129` 25 个 `useState` 平铺 → `useReducer` 按「会话 / 遮罩 / 弹窗」三簇收敛；`tab`(:87) 与 `mode`(:88) 两套导航态合并；
  `db` 走 Context（`PracticeView.jsx:138-155` 收 15 个 props）。
- `SegmentSheet.jsx:85-98, 652-678` 用 4 个互斥布尔（drawing/regionMode/regionCut/cutMode）表达工具态，`selectTool` 手动重置 7 个 state → 单 `tool` reducer。
- `PracticeView.jsx:196-345` 约 150 行巨型 effect → `useSegmentation(image, db)`。

### 性能
- `SegmentSheet.jsx:388-390` `hashImageData(image)` 在 render body（每次 ≈20 万次采样，拖框 L749 每 pointermove 触发）→ `useMemo([image])`。
- `PracticeView.jsx:618` `boxToViewBox` deps 导致 `:814-835` 键盘 effect 每次 touchmove 重挂 keydown → ref 持最新 handler。
- `SegmentSheet.jsx:720-750` 拖动每帧 `setEditedBoxes` → 全部字框 div 重渲染 → `React.memo(SegBox)`。
- `PracticeView.jsx:1041-1045, 1089-1104` 6 个 SVG `<image>` 都引用全分辨率 dataUrl（60 px 缩略图也解 4000×4500 原图）→ 用 canvas 预裁缩略图。
- `wechatArticle.js:243-297` dHash 按 `naturalWidth` 建全尺寸 canvas（2539×3279 → 33 MB ImageData）只为抽 36 像素 → 画到 128×128。
- `downscale.js:19-35` `new Image()` 完整解码 5000×4000 原图只为读宽高，L60-88 再解码一次 → 复用 `wechatArticle.js:70-105` 的文件头解析。

### 重复代码
- 单字留白 padding 3 份（`PracticeView.jsx:423-435`、`:602-619`、`SegmentSheet.jsx:346-360`）→ `utils/boxToViewBox.js`。
- 手势状态机 3 处（PracticeView / SegmentSheet / FreeZoomViewer）→ `useGesture`；`SegmentSheet.jsx:1034-1059` mouse/touch 与 pointer 混用 → 统一 Pointer Events。
- `inkProfile.js:15-38` 是 `segment.js:329-353` 的逐字节拷贝；`clamp` 三份、`median` 两份、`isNative` 两份、UA 两份、Image 释放手写 6 处
  → `utils/math.js`、`utils/env.js`、`utils/image/render.js`。
- 4 套 IndexedDB 封装（`albumStore.js:76-87` / `practiceStore.js:19-27` / `segmentCache.js:53-61` 与 `:124-132` 逐字相同）→ `utils/db.js`。
- `sortByReadingOrder`（`segment.js:797-813`，舍入比较非传递）与 `boxEdit.js:27-41` 是两套不同排序 → 统一为分桶 + 组内排序。
- `segment.js` 1843 行拆 `binarize / projection / bands / grid / measure / index` 六模块，常量 `Object.freeze`，
  `SEGMENT_ALGORITHM_VERSION` 可由常量哈希自动派生（解开「改算法必须记得手动 +1」的跨文件耦合）；注释里的实测数据搬到 `docs/segment-notes.md`。

### 死代码 / 失效逻辑
- `App.jsx:129` `headerScrolled`（`setHeaderScrolled` 全项目无调用）；`ImportSheet.jsx:38` `importing` 永不 set；
  `ImportSheet.jsx:23-24` `CACHE_TTL` 声明但 `:77-85` 读缓存不查 `at`（缓存永不过期）；`:400` `quickHash` 与 `utils/imageHash.js` 重复；
  `segment.js:1339` `absorbFragments` 导出无引用；`httpClient.js:122` 第二个 `replace` 是死代码。
- React 17+ 根节点 touch 监听是 passive：`PracticeView.jsx:765,782`、`SegmentSheet.jsx:475,484,498`、`FreeZoomViewer.jsx:186,207` 的 `preventDefault()` 无效且控制台告警，
  实际靠 `index.css` 的 `touch-action: none` → 删掉。

### 可访问性
- 弹窗补 `role=dialog aria-modal` / 焦点陷阱 / Escape；tabbar `role=tab`；分段控件 `aria-pressed`；`PracticeView.jsx:965` `stage-hotspot` 有 `tabIndex` 无 `onKeyDown`。

### 文案与样式
- ~130 条中文硬编码散落 7 个组件 → `src/i18n/zh-CN.js`，先迁带插值的 `SegmentSheet.jsx:885-900 toolHint`。
- `SettingsView.jsx:132-176`、`Library.jsx:67-198` 多处内联 `fontSize: 12.5` / `color: 'var(--ink-3)'` 绕过令牌 → `.hint-sm` / `.muted`。
- `index.css`：`.app-header--scrolled :134`（配合死状态）、`.seg-box--editable :1371 ≈ :1450`、`.shufa-warn :2383` 未引用。

### 仓库卫生
- `.opencode/`（9 个文件）是 AI 工具配置，不该入库 → `git rm --cached` + `.gitignore`。
- `altstore/ipa/` 已 5 个 IPA 22 MB，每版 +4.3 MB 永久增长 → CI 只保留最近 2 版（旧版仍在 GitHub Release 归档）。
- 历史里提交过 `node_modules`（react-icons 40 MB、esbuild 9 MB、tesseract wasm 9 MB），pack 168 MB。
  `git filter-repo` 可压到 ~20 MB，但会改写所有 hash，需权衡后决定；至少确保 `.gitignore` 已覆盖（当前是）。
- README L638 标注「v1.6.0（未发布）」，但 tag `v1.6.0` 与 `altstore/ipa/calligraphy-1.6.0.ipa` 都已存在 → 改为已发布。

---

## 明确不做（沿用 `openspec/changes/multi-page-albums.md:51-54` 与 `practice-progress-design.md:4,137` 的红线）

OCR 文字识别 · 拍照对比评分 · 云同步 / 账号 · 「已掌握」标记 · 跨字帖对齐 / 等距推断 / 字位模板映射。
这些是经过实测与设计讨论后的决策，本规划不建议重新打开。

---

## 建议节奏

| 版本 | 内容 | 预估 |
|---|---|---|
| **v1.6.1**（本周） | P0 全部 5 项 + E2E 补「详情→返回」 | 半天 |
| **v1.7.0** | 备份恢复 · Blob 存储 · Worker 切分 · IDB 事务/索引 · 网络层 · lint/ts-check/vitest · 主包拆分 | 2~3 周 |
| **v1.8.0** | 横排字帖 · 印章识别 · 拓片模式 · 首次引导 · 排序 | 2~3 周 |
| 持续 | P3 随改动到的文件顺手重构；每次发版前 `npm test` + E2E 全绿 | — |

### 验收标准（避免再次「测试全绿但线上白屏」）

- E2E 增加一条「遍历每个页面的返回按钮」冒烟用例；
- 任何写 IndexedDB 的路径都有 `.catch` + toast，quota 单独提示；
- 字帖库浏览页按需加载后，首屏解析 JS 从 463 KB 降到 ~240 KB；
- 1600×1200 字帖「打开 → 可拖动」期间主线程无 >100 ms 长任务（Performance 面板验证）。
