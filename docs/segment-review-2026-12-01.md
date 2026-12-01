# 字框切分优化 · 旁观评审（2026-12-01）

> 另一会话正在改 `segment.js` / `SegmentSheet.jsx` / `segmentWorkerClient.js`（掩码底色、
> 人工选色、朱红过滤、Worker 化）。本文只做观察 + 实测 + 改进建议，**没有改动仓库源码**。
> 所有数据都可复现：脚本在 `/tmp`（一次性），输入是 `scripts/fixtures/segment/` 的 15 套
> 真实图掩码，以及用 PIL 按 `gen-segment-fixtures.py` 的缩放规则导出的 `/tmp/fx/*.rgba`
> （原始图仍在 `~/Downloads` / `docs/screens`）。
>
> **2026-12-01 晚更新：本文的 P0 / P1 项已全部落地（v15），落地清单与验证见文末 §13。**

---

## 0. 结论速览

| 级别   | 问题                                                                                            | 影响                                                                                    |
| ------ | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| **P0** | 手动框的读写用了两套 key（`SegmentSheet.jsx:232-239` vs `:459-460`），`PracticeView` 还是第三套 | **手动调整关掉编辑页就丢**；临摹页与编辑页看到的框不一致；临摹页重切时丢掉底色/选色设置 |
| **P0** | 改了 `buildInkMask` 但 `SEGMENT_ALGORITHM_VERSION` 仍是 13                                      | 老用户命中旧缓存，新掩码永远不生效                                                      |
| **P0** | 纯二值图（0/255）Otsu 退化 → 掩码全空                                                           | 截图/1-bit 扫描件直接「切分失败」                                                       |
| **P0** | golden 夹具里的 ink 掩码是旧算法产出的                                                          | 掩码层改动完全测不到；夹具已不代表线上行为                                              |
| **P1** | 行格线 `minStep` 用图高 6% 做下限                                                               | 已知「水平格线漏检一半」的真因；修完 yi-grid 81→162 框                                  |
| **P1** | 格线路径不精修、不过滤空格                                                                      | 框比字大一圈、字不居中；空格也占一个「字」                                              |
| **P1** | 候选切线复用不到当前掩码设置                                                                    | 缓存命中后，找候选线用的是默认掩码（黑底帖会找错）                                      |
| **P1** | 只选了一半颜色也触发重切                                                                        | 白算一次 + 每条色组合留一条缓存；同色可选中 → 必空                                      |
| **P2** | 横排没有真正的投影链路                                                                          | 5/15 夹具直接 FAIL，且 0 个横排夹具                                                     |

---

## 1. P0-1 手动框的 key 错位（回归，正在发生）

同一份状态在组件里被推导了两次，改了一处没改另一处：

```js
// 读取（useEffect 内，L232-239）—— 多了 ignoreRed 后缀
const baseKey = `${hashImageData(image)}:${layout}:${hasGrid ? 'grid' : 'free'}:${
  ignoreRed ? 'no-red' : 'all'
}`;
const manualKey = `${baseKey}:manual`; // …:free:all:manual / …:free:no-red:manual

// 写入（组件体，L459-460）—— 还是老写法
const baseKey = image ? `${hashImageData(image)}:${layout}:${hasGrid ? 'grid' : 'free'}` : '';
const manualKey = baseKey ? `${baseKey}:manual` : ''; // …:free:manual
```

`git show HEAD:src/components/SegmentSheet.jsx` 里两处是同一个 `cacheKey`，所以这是本次
`ignoreRed` 进 baseKey 时引入的**新回归**。三个后果：

1. `applyBoxes()`（L690）把手动框写到 `…:free:manual`，重开编辑页却去读
   `…:free:all:manual` → **永远读不到，手动结果丢失**。
2. 「重新切分」里的 `deleteSegmentation(db, `${cacheKey}:manual`)`（L308）删的是
   `…:free:all:auto:manual`，同样删不掉。
3. `handleResetEdit()`（L934）删的是 L460 的 key，`…:free:manual` 的孤儿记录永远留着
   （既读不到也删不掉，白占 IndexedDB）。

**建议修法（推荐一次性收口）**：把 key 推导抽成一个纯函数，读写共用：

```js
// src/utils/segmentCache.js
export const segmentationKeys = (hash, { layout, hasGrid, ignoreRed }) => {
  const base = `${hash}:${layout}:${hasGrid ? 'grid' : 'free'}`;
  return {
    // 底色 / 选色 / 朱红过滤只影响自动切分 → 全部进自动 key，不进 manual key
    auto: `${base}:${ignoreRed ? 'no-red' : 'all'}`, // + `:${inkStyle}${colorSuffix}` 由调用方拼
    manual: `${base}:manual`,
  };
};
```

这样也顺带修掉「切换底色/选色后手动框消失或设置不生效」的两种不一致：
现在 `inkStyle` 不进 baseKey（改底色时手动框保留，但**改完底色根本不会重切**，因为手动
缓存先命中直接 return），而 `ignoreRed` 进了 baseKey（一勾选手动框就"消失"）。两者都不对。

**同一个 key 分裂还波及了 PracticeView**（`PracticeView.jsx:201/233-235/278/301`，行号截至 21:35 的 working tree）：

- 它仍按旧格式 `hash:layout:grid|free` 读自动结果 → 读不到编辑页新写的
  `…:all:auto`，于是**第一次进临摹页会重切一次**（之后它能命中自己写的旧 key），
  而且这次重切**只传 layout/hasGrid，不带 inkStyle/ignoreRed/inkColor/paperColor**
  → 用户在编辑页选的黑底/选色/朱红过滤在临摹页失效（黑底帖会退回自动判据）。
- 它还把重切结果写回旧 key → 同一张图两份自动记录（新 key 一份、旧 key 一份）；
  之后编辑页再「重新切分」只更新新 key，临摹页仍用旧 key 的旧框，两边持续分叉。
- 它读手动结果用的也是旧 key，而 `applyBoxes()` 写的正好是旧 key → **临摹页看到的是
  手动框，编辑页重新打开看到的却是自动框**，两边不一致；在编辑页再改一次又会从自动框
  开始。

> 顺带建议：给这个 key 推导加一条单测（仓库已有「读源码断言」的先例，如
> `test-segment.mjs` 的 `Worker 链路透传 inkStyle`），否则同类错位还会再犯。

---

## 2. P0-2 算法版本没升，新掩码会被旧缓存挡住

`segmentCache.js:33` 还是 `SEGMENT_ALGORITHM_VERSION = 13`。但本次改动会改变「同一张图
切出哪些框」——实测（旧掩码 vs 新 `buildInkMask`，同一 `segmentFromMasks`）：

| 夹具               | 旧             | 新               | 说明                                                                                       |
| ------------------ | -------------- | ---------------- | ------------------------------------------------------------------------------------------ |
| full-screenshot    | 165 框 / 13 列 | **34 框 / 6 列** | 红格线/红色按钮不再算墨迹                                                                  |
| shi-vertical       | 18 框 / 4 列   | **16 框 / 3 列** | 两枚朱红印章（旧 #17/#18）和一枚 401px 宽的跨列框（旧 #13）消失，剩右 6 / 中 7 / 左 3 三列 |
| cursive-tall-glyph | 56 框          | 57 框            | 边缘差异                                                                                   |
| 其余 12 套         | —              | 完全一致         | IoU=1.000                                                                                  |

净效果是**变好**的（红格、朱丝栏、印章都被无彩色过滤吃掉），但版本号不升，所有已经
切过一次的老用户都看不到。`segment.js` 顶部注释已经写明这条纪律。

---

## 3. P0-3 纯二值图 Otsu 退化 → 掩码全空

`segment.js:389` 用严格小于：`if (gray[p] < threshold)`。而 `otsuThreshold` 在双峰图上
返回的是**低峰所在的灰度值本身**（循环用 `>` 保留第一个最大值）。于是：

```
400×300、黑=0 白=255、无噪声 → threshold=0 → gray < 0 恒假 → ink=0 → segmentFromMasks → FAILED
```

修复前后实测：

|                | threshold | ink 像素 | 结果   |
| -------------- | --------- | -------- | ------ |
| `< threshold`  | 0         | 0        | FAILED |
| `<= threshold` | 0         | 26121    | 1 框   |

真实场景：1-bit 扫描件、矢量字帖导出 PNG、纯黑纯白的界面截图。真实照片因为噪声不会
触发，所以一直没暴露。

安全性：15 套真实夹具里「灰度恰好等于阈值」的像素只有 **0.014%–0.111%**，改成 `<=`
后所有夹具输出**逐框完全一致**（已用打补丁的副本跑过 15×2 个 case 验证）。

---

## 4. P0-4 golden 夹具的掩码已经过期

`test-segment-fixtures.mjs` 只把 `*.ink.bin` / `*.faint.bin` 喂给 `segmentFromMasks`，
**不经过 `buildInkMask`**。而 `gen-segment-fixtures.py` 里是 python 重写的旧算法
（无无彩墨过滤、无黑底内容区裁剪）。实测 JS 新掩码 vs 夹具掩码：

| 夹具            | threshold | ink IoU   | 被新逻辑剔除的像素    |
| --------------- | --------- | --------- | --------------------- |
| big-glyph ×5    | 完全一致  | 1.000     | 0                     |
| dense-grid      | 128 = 128 | **0.784** | 30 987（红色界格）    |
| real-photo      | 117 = 117 | **0.834** | 17 461（红界格）      |
| full-screenshot | 169 = 169 | **0.841** | 56 519（红格+红按钮） |
| shi-vertical    | 129 = 129 | **0.866** | 26 416（朱丝栏+印章） |

也就是说：**夹具测试全绿，但线上掩码已经和夹具不是同一份东西**。`faint` IoU 0.991–1.000
说明格线检测暂时没受影响，但 ink 的差异已经足以改变切分结果（见 P0-2 表格）。

建议二选一（推荐 ①）：

1. **加「掩码级」夹具**：把源图缩到分析尺寸后以 gzip 压缩入库（`zlib` 是 Node 内置，无需
   新依赖），由 `scripts/gen-segment-masks.mjs` 调**真实 `buildInkMask`** 生成 `ink/faint`
   快照。这样底色、选色、朱红、无彩墨过滤全部有回归保护。
   **→ 已落地（§13）：`scripts/fixtures/segment-mask/` 3 张真实图 / 5 个 case，约 1.3 MB。**
2. 让 `gen-segment-fixtures.py` 同步新逻辑并重新生成 `.ink.bin`。缺点：python 再实现一遍
   JS 的颜色分类，必然漂移。

另外夹具覆盖缺口：**横排 0 个 case**、**选色/底色 0 个 case**（现有 4 条选色测试都是
32×16 的合成图）。

---

## 5. P1-1 行格线 minStep 用错了基准（「水平格线漏检一半」的真因）

`segment.js:1651-1652`：

```js
const vertical = longestArithmetic(pickPeaks(colRatio, height), Math.round(width * 0.06));
const horizontal = longestArithmetic(pickPeaks(rowRatio, width), Math.round(height * 0.06));
```

`longestArithmetic` 要求 `step >= minStep`。yi-grid（马说，762×1280）真实格距 **57px**：
列方向下限 `762*0.06 = 46` ✓；行方向下限 `1280*0.06 = 77` ✗ → 只能锁到隔行线 113px →
每格塞两个字（夹具里如实记着这个已知缺陷：81 框）。

打补丁（行格下限跟列格同量级）：

```js
const vertical = longestArithmetic(pickPeaks(colRatio, height), Math.round(width * 0.06));
// 行格间距应与列格同量级：已有列格时用它的一半做下限，
// 避免「按图高 6%」把真实行距（4.5% 图高）整个挡掉、只锁到隔行线
const rowMinStep = vertical
  ? Math.max(3, Math.round(vertical.step * 0.5))
  : Math.max(3, Math.round(Math.min(width, height) * 0.06));
const horizontal = longestArithmetic(pickPeaks(rowRatio, width), rowMinStep);
```

验证（15 套夹具 × hasGrid true/false 全跑一遍）：

```
yi-grid hasGrid=true  81 框 / H step 113  →  162 框 / H step 56   （9 列 × 18 行，空格仅 2 个）
其余 29 个 case 全部逐框一致
```

162 格 = 9 列 × 18 行，与图上真实格数一致（空格仅 2 个）。这是本次评审里**收益最大的一处**：
一张方格字帖从「每格两字、必须逐字手动拆」变成开箱即用。

> 注意：这个改动会命中夹具快照（yi-grid grid case 81→162），属于预期更新；
> 同时要 +1 `SEGMENT_ALGORITHM_VERSION`。

---

## 6. P1-2 格线路径不精修、不过滤空格

`boxesFromGridLines`（L1672）直接把格线当框边返回；而 `buildGridBoxes`（L1155）会
`inkCoverage < 0.02 → 跳过` 再 `refineToGlyph` 居中收边。两条网格路径行为不一致：

- 空格子也会成为一个「字」（yi-grid 修好后仍有 2 个空格）；
- 框 = 整格，字在格里偏一侧时（行书写方格）临摹页会明显偏心；
- 实测 yi-grid 每格墨迹外接框只占格面积 ~79%，收边后视觉上更接近单字。

建议在 `segmentFromMasks` 的 grid-lines 分支里对 `gridBoxes` 复用
`inkCoverage` + `refineToGlyph`（两者都在同文件、已导出/可内部调用）。

---

## 7. P1-3 候选切线拿不到当前掩码设置

`getCandidateBoundaries(imageSrc, { mask })` 只有在 `maskRef.current` 有值时才复用；
而缓存命中时（打开字帖的常见路径）`maskRef` 是空的，于是 `inkProfile.js:112` 用
**默认参数**重建掩码：`buildInkMask(img, undefined, { withFaint: false })`，丢掉了
`inkStyle / ignoreRed / inkColor / paperColor`。

后果：黑底帖（`inkStyle='dark'`）或开了朱红过滤的图，从缓存打开后「找候选线 / 区域切分」
用的是一份极性完全相反的掩码 → 候选线落在字中间。

建议：把掩码选项透传进去（`{ inkStyle, ignoreRed, inkColor, paperColor }`），或干脆让
`segmentCharacters` 在缓存命中时也回填 `maskRef`（多花 15ms 换一致性）。

---

## 8. P1-4 选色流程的小坑

1. **只选一半就重切**：`useEffect` 依赖 `inkColor/paperColor`（L334），点第一个色块就会
   用「只有字色」的参数重跑一次；`buildInkMask` 要求两色齐备才走颜色距离，所以这次
   计算**结果与之前完全相同**，只是白算 + 在缓存里留下 `…:c60,60,60_x` 这条永不命中
   的新记录（试 3 套配色 = 3 条）。
   建议：`if (Boolean(inkColor) !== Boolean(paperColor)) return;`，或把 `colorSuffix`
   只在两色齐备时拼上。
2. **同一个色块能同时被选成字色和纸色**：`dInk <= dPaper*0.9` 在 `dInk === dPaper` 时恒假
   → ink 全 0 → `failed: 'empty'`，用户只看到「没切出来」。建议已选为字色的色块在纸色
   阶段置灰。
3. 调色板取 240px 缩略图（`colorPalette.js`），细朱丝栏/小印章可能压根不在色板里 ——
   这是可接受的取舍，但「从图中选颜色」的文案可以补一句「取的是全图主色」。

---

## 9. P2 性能：Worker 的收益和真实瓶颈错位

实测（Node 同引擎，真实夹具，含 canvas 取像素的模拟）：

| 阶段                                   | 耗时                                      |
| -------------------------------------- | ----------------------------------------- |
| `buildInkMask` `withFaint:false`       | 8–45 ms                                   |
| `buildInkMask` `withFaint:true`        | **375–1196 ms**（1600×1200 合成图 2.2 s） |
| `segmentFromMasks`（进 Worker 的那段） | **10–15 ms**                              |

结论：

- 搬进 Worker 的 `segmentFromMasks` 只占 10–15ms，收益很小；
- 真正卡主线程的是 `faint`（每像素 25 次邻域采样 + 排序），它**仍在主线程**，且只在
  `hasGrid` 时触发 → 用户勾「这张字帖带格子线」时会冻 0.4–1.2s。
- 我试过用积分图局部均值替换中位数：耗时降到 3–21ms，但和 golden faint 的 IoU 只有
  0.20–0.57（中位数换成均值后 faint 语义变了），**不是等价替换**。
- **推荐做法**：把 `faint` 挪进 Worker（`gray` 是现成的 `Uint8Array`，`transfer` 零拷贝；
  `buildInkMask` 只把 `ink/threshold/region` 算完就返回），输出完全不变，主线程不再冻。

其他小项：

- `SegmentSheet.jsx:214` 先 new Image 取 naturalWidth（读完 release），L272 的
  `segmentCharacters` 又 decode 一次 → **每次打开都解码两遍**。可以把已 decode 的
  `img` 传进去，或让 `segmentCharacters` 回传尺寸。
- `segmentWorkerClient.js` 没有超时：Worker 若静默死掉（不触发 `onerror`），
  `pending` 里的 Promise 永不 settle，UI 永久停在 loading。建议 `setTimeout` 兜底
  然后回退同步路径；`onerror` 里补 `worker.terminate()`。
- `detectInvertedContentBorder` 无条件算一遍，但 `inkStyle==='light'` 时结果没用到；
  可延后到需要时再算（省一次全图扫描，几毫秒级）。
- `ignoreRed` 为了给 faint 跳过大红像素，额外开了一份 W×H 的 `redMask`；faint 循环里
  直接判色相即可省掉这份缓冲。

---

## 10. P2 横排没有真正的链路

`segmentFromMasks` 只有 `if (layout === 'vertical') { … }`（L1792），没有横排分支。
`layout='horizontal'` 时 `boxes` 一直是空 → 只能落到「字距退化 → `buildGridBoxes`」这条
兜底（`strategy: 'grid'`，均匀网格，不按真实空白切）。实测 15 套夹具：

```
横排：5 套 FAIL（全部单列大字），其余 10 套走 grid 兜底
夹具里横排 case：0 个
```

如果面板上的「横排」是给现代横排字帖用的，现在的结果基本不可用；要么补行优先的
对称链路（先 `projectRows` 切行、再行内 `projectColumns` 切字），要么在 UI 上标注
「横排为实验性」。至少先补 2–3 个横排夹具。

---

## 11. 关于新的掩码逻辑本身（净评价）

正面：无彩色过滤 + 黑底内容区裁剪，实测把「红界格 / 朱丝栏 / 朱红印章」从墨迹里摘掉，
在 shi-vertical（18→16 框：两枚印章框 + 一枚 401px 宽的跨列框消失）和 full-screenshot
（165→34 框）上都是明显改善，且没有误杀真实墨迹（15 套里被剔除的像素色度中位数
71–133，都是彩色干扰）。

需要留意的三点：

1. **无彩墨过滤是隐式、全局、不可关的**。遇到「黑字 + 朱笔批注/朱书」的帖子，朱笔会被
   静默删光，用户只会觉得「切不出来」。建议：要么给个「保留彩色墨迹」开关，要么在
   `debug` 里带上 `removedColorPixels` 并在空结果时给一句提示。
2. **和 `ignoreRed` 职责重叠**：鲜红印已经被无彩墨过滤兜底，`ignoreRed` 只剩「低饱和暗红印」
   这一点独立作用（测试注释里也写了）。两个开关 + 选色器三套机制，优先级是
   `显式选色 > inkStyle > 无彩墨 > ignoreRed`，UI 上完全看不出来。建议合并成一个
   「彩色干扰」下拉，或至少在菜单里写清「已自动过滤高饱和彩色」。
3. **显式选色时不应再跑自动过滤器**：现在 `explicitColors` 分支之后仍会执行无彩墨剔除
   （L429 `if (achromaticInk)` 没有排除 `explicitColors`）。用户既然指定了字色，就应
   完全尊重；否则选了「偏彩色但中位色度 < 35」的墨色会被削掉一部分。一行判断即可：
   `if (!explicitColors && achromaticInk)`。

---

## 12. 建议的实施顺序

1. **P0-1** key 收口（抽 `segmentationKeys`，读写共用）+ 一条单测 → 立刻修数据丢失。
2. **P0-2** `SEGMENT_ALGORITHM_VERSION = 14` + 版本注释。
3. **P0-3** `gray[p] <= threshold`（已验证 0 副作用）。
4. **P1-1** 行格 `minStep`（已验证只动 yi-grid 一个 case）+ 更新快照 + 版本号已在第 2 步。
5. **P0-4** 掩码级夹具（先做 3 张代表图），把底色/选色/朱红纳入回归。
6. **P1-2 / P1-3 / P1-4**。
7. **P2** faint 进 Worker、单次解码、Worker 超时、横排链路。

---

## 附：复现命令（脚本均为一次性，未入库）

```bash
# 1) 真实图 → 分析尺寸 RGBA（PIL 按 gen-segment-fixtures.py 的规则缩放）
python3 - <<'PY'   # 见 /tmp 下同名流程，输出 /tmp/fx/*.rgba + *.meta.json
PY

# 2) JS buildInkMask vs 夹具掩码：阈值 / ink IoU / faint IoU / 耗时
node /tmp/real-mask-check.mjs

# 3) 旧掩码 vs 新掩码 各自的切分结果
node /tmp/mask-to-boxes.mjs

# 4) 二值图退化
node /tmp/bitonal.mjs

# 5) 行格 minStep 修复对比（15 套 × hasGrid）
node /tmp/patch-verify.mjs

# 6) 横排覆盖情况
node /tmp/horizontal.mjs
```

---

## 13. 落地记录（v15，2026-12-01 晚）

`SEGMENT_ALGORITHM_VERSION` 13 → **15**（14 是另一会话的选色铺纸区；15 是本轮）。

### 13.1 P0

| 项                | 改动                                                                                                                                                                                | 验证                                                                           |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **P0-1 key 收口** | `segmentCache.js` 新增 `segmentationKeys(hash, settings)` 作为唯一推导；编辑页读取/写入/重切删除、临摹页读取/重切/取景写回全部改用它。手动键固定为 `hash:layout:grid/free:manual`，与 v1.6.0 一致（老用户的手动框不丢）                             | `test-segment-version.mjs` 新增 2 条（键稳定性 + 禁止手拼 `:manual`）；真实浏览器 E2E：导入 → 删 1 框 → 退出 → 重进，30→30 框保持，IndexedDB 里键为 `…:free:all:auto` / `…:free:manual` |
| **P0-2 版本号**   | 14 → 15，补 v15 注释                                                                                                                                                                | `test-segment-version.mjs` 断言 15                                             |
| **P0-3 二值图**   | `gray[p] < threshold` → `<=`                                                                                                                                                        | 新增单测：0/255 图 threshold=0 时 ink 不再为空；15 套真实夹具逐框无变化        |
| **P0-4 掩码夹具** | 新增 `scripts/fixtures/segment-mask/`（3 张真实图 gzip RGB + 5 个 case 的 ink/faint 位压缩快照）、`scripts/gen-segment-masks.mjs`、`scripts/test-segment-mask.mjs`，已进 `npm test` | 18 条：逐像素比对 + 「外圈不算墨迹」「高饱和红不算墨迹」「墨迹非空」语义不变量 |

### 13.2 P1

| 项                                | 改动                                                                                                                               | 验证                                                                                                                      |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **P1-1 行格 minStep**             | 行格下限改为「列格 step 的一半」，无列格时退回短边 6%                                                                              | yi-grid grid case **81 → 160 框**（162 格去掉 2 个空格），其余 29 个夹具 case 逐框一致；新增单测（57px 行距必须全部识别） |
| **P1-2 格线框精修**               | `segmentFromMasks` 的 grid-lines 分支对每格复用 `refineToGlyph`（顺带过滤空格）                                                    | 新增单测：空格不出框、框按墨迹收边且不越格                                                                                |
| **P1-3 候选切线掩码**             | `getCandidateBoundaries` 透传 `inkStyle/ignoreRed/inkColor/paperColor`；编辑页两处调用都带上                                       | 新增源码断言 + 既有 inkprofile 测试                                                                                       |
| **P1-4 选色流程**                 | 只有两色齐备才算显式选色（`colorKey`，只选一半不重切、不进键）；同一色块不能同时当字色/纸色（禁用 + 变灰）；调色板用完释放解码位图 | `test-segment` 选色断言更新；浏览器冒烟覆盖选色路径                                                                       |
| **P1-5 显式选色不再跑自动过滤器** | `if (!explicitColors) { …无彩墨统计… }`                                                                                            | 既有显式选色测试全绿                                                                                                      |
| **P1-6 手动结果提示**             | 有手动框时菜单顶部提示「改底色/选色/印章过滤需点重新切分」                                                                         | 无自动化（纯文案）                                                                                                        |

### 13.3 P2

| 项                  | 改动                                                                                                                                                                                                                                                                           | 验证                                                                                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **faint 进 Worker** | 抽出 `buildFaintMask(gray, ink, w, h, threshold, region, skip)`；主线程一律 `withFaint:false`，有格模式把 `gray/redMask/threshold/region` 交给 Worker 算，Worker 不可用时本地回退。gray/redMask 用**复制而非 transfer**（transfer 后回退路径会拿到空掩码），复制 ~0.5ms 可忽略 | `scripts/test-worker-segment.mjs` 新增 gray 路径（Worker 内部 faint 与主线程逐框一致）+ 回退路径（把 `window.Worker` 换成抛错构造器，仍能切出 4 框）；浏览器冒烟 Worker/同步一致 |
| **Worker 超时**     | 20s 超时 reject 回退同步；`onerror` 补 `terminate()`                                                                                                                                                                                                                           | 代码审查（难以稳定复现静默死亡）                                                                                                                                                 |
| **单次解码**        | 编辑页取尺寸的位图通过 `preloadedImage` 复用给 `segmentCharacters`，不再解码两次；所有权仍归调用方                                                                                                                                                                             | 既有「用完释放位图」测试仍绿；浏览器链路通过                                                                                                                                     |
| **横排**            | **未实现**（面板已无横排入口，属死路径，见 §10）                                                                                                                                                                                                                               | —                                                                                                                                                                                |

### 13.4 回归结果

```
npm test                全部通过（segment 113 / version 22 / mask 18 / fixtures 25 / 其余不变）
npm run lint            通过
npm run typecheck       通过
npm run build           通过（Worker 独立 chunk 14.95 kB）
test-worker-segment.mjs PASS（含 gray 内部算 faint）
浏览器冒烟              Worker/同步一致、底色/选色/朱红路径均能出框
```

### 13.5 仍可继续（未做）

- **横排链路**：面板入口已移除，若将来要做，先补 2~3 个横排夹具再实现行优先投影。
- **手动框与设置变更的语义**：现在「有手动框 → 改设置不自动重切」（菜单已提示）。若希望
  改设置即重切，需要把掩码设置存进手动记录并比对。
- **黑底帖单侧白纸边**：自动反色后仍会把浅色纸边算成墨迹（`big-glyph-edge-band` 已知限制，
  约 4% 框外墨迹）；要彻底解决需要「单侧纸边」检测，而不是只认四周包边。
