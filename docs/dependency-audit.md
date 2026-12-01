# 依赖漏洞处理记录（2026-12-02）

> 起因：推送后 GitHub 提示仓库有 77 个依赖漏洞（3 critical / 42 high），当时的判断是
> 「node_modules 里的 Vite 4 时代遗留，改依赖不在本次范围」。
> **这个判断两处都不对**，见 §1。本文记录核对结果、本次实际改了什么、还剩什么要单独处理。

---

## 0. 结论速览

| 项                    | 处理前                                 | 处理后                                                         |
| --------------------- | -------------------------------------- | -------------------------------------------------------------- |
| 本地 `npm audit`      | 13（3 moderate / 6 high / 4 critical） | **5**（3 moderate / 1 high / 1 critical）                      |
| `package.json` 版本号 | —                                      | **一个都没动**（全部在原 `^` range 内刷新）                    |
| critical 的 Capacitor | `@capacitor/{android,ios}@6.2.0` 中招  | lockfile 已到 `6.2.4`，**但需 `cap sync` 才生效**              |
| 剩余 5 个             | —                                      | 全在 `@capacitor/cli` 链，需升到 cli@9（破坏性），留给单独处理 |

---

## 1. 先纠正两个前提

**① GitHub 不扫 `node_modules`。** 它在 `.gitignore` 里，远端根本看不到。Dependabot 扫的是
**入库的清单文件**。本仓库入库的 npm 清单只有两个：

```
package-lock.json              # 主应用
.opencode/package-lock.json    # agent 工具的本地依赖（本次已移出跟踪）
```

**② 本地没有 Vite 4。** 实测：

```
node_modules/vite/package.json            -> 6.4.6
node_modules/rollup/package.json          -> 4.69.2
node_modules/esbuild/package.json         -> 0.25.12
node_modules/@vitejs/plugin-react         -> 4.7.0
```

`package.json` 里也是 `vite: ^6.4.6`。「Vite 4 时代遗留」不成立——那是更早的历史，lockfile
早已刷新过。

**③ 数字对不上：GitHub 说 77，本地同一份 lockfile 是 13。** 两者不应该差这么多。可能原因：
告警是历史累积且未随 lockfile 刷新自动关闭、或来自别的清单/分支。**这一条本次没能核实**——
本机没有 `gh`、`HOMEBREW_GITHUB_API_TOKEN` 调 API 返回 401，读不到
`/repos/.../dependabot/alerts`。需要人工到 Security 页确认：

```
https://github.com/caipanjin/calligraphy_app/security/dependabot
```

对着列表看「Manifest」一列指向哪个文件、`State` 是不是还是 open。若确实指向
`package-lock.json` 且仍是 open，说明远端这份 lockfile 与本地不一致，值得再查一次。

---

## 2. 本次做了什么

### 2.1 刷新 lockfile（不动 `package.json`）

`npm audit fix`（**不加 `--force`**），10 个包全部落在已有 `^` range 内，属补丁级：

```
@capacitor/android  6.2.0 -> 6.2.4    @capacitor/ios  6.2.0 -> 6.2.4
@capacitor/cli      6.2.0 -> 6.2.4    @xmldom/xmldom  0.8.10 -> 0.8.15
zod                 4.3.6 -> 4.6.7    yaml            2.8.2 -> 2.9.1
minimatch           8.0.4 -> 8.0.7    picomatch       2.3.1 -> 2.3.2
cross-spawn         7.0.6 -> 7.1.2    brace-expansion 2.0.1 -> 2.1.8
```

**关键点：被顺手修掉的 2 个 critical 不是构建噪音，是运行时的 WebView 漏洞。**

```
GHSA-rvm3-566m-v7fv  @capacitor/{android,ios} 6.0.0 - 6.2.1
"remote content can be loaded at the app origin via the internal HTTP proxy path"
```

即远程内容可以以 app 源加载，直接绕开同源策略。对把临摹页、字帖、外部链接都塞进
WebView 的这个 App 来说，这条比其它所有漏洞加起来都重要。**它原本被归类成
「Vite 4 遗留、回头再说」，差点被放过。**

验证：`npm test`（17 + 11 passed）、`npm run build`（653ms）、`eslint .`、`tsc --noEmit` 全绿。

### 2.2 把 `.opencode/package-lock.json` 移出跟踪

`.opencode/` 只应该共享 `command/` 与 `skills/`。但 `package-lock.json` 被提交了，而同目录的
`package.json` / `bun.lock` / `node_modules` 都被 `.opencode/.gitignore` 忽略——也就是说
**入库一个没有同名清单的 lockfile，属于误提交**，后果是让 Dependabot 多扫一份清单、只产噪音。

处理：`git rm --cached .opencode/package-lock.json`，规则写进根 `.gitignore`（原
`.opencode/.gitignore` 本身也从未入库，规则留在根目录对所有人一致生效）。

---

## 3. 还剩 5 个：全在 `@capacitor/cli` 链

```
tar        critical   <=7.5.20        （经 @capacitor/cli）
@capacitor/cli  high  6.x
glob / rimraf / minimatch  moderate   （经 @capacitor/cli）
```

为什么不动：`npm audit fix` 给出的唯一解法是 **`@capacitor/cli@9.0.0`**，跨大版本。
cli 只在 `npx cap sync` 时跑，**不进入 App 包**，所以这 5 个的真实风险是「构建机/CI 上
解压不可信归档」——本项目 `cap sync` 处理的是自己的 `dist/`，不接触外部 tar，实际可利用性低。
合理做法是跟 Capacitor 大版本升级（cli 7/8/9 + android/ios 同步升）一起做，单独处理：

```bash
# 回头单独开一个 change 做，注意 cap 大版本要 android/ios 一起升
npm i -D @capacitor/cli@9 @capacitor/android@9 @capacitor/ios@9
npx cap sync
```

---

## 4. ⚠️ 必须补的一步：`cap sync`（否则 critical 修复是空的）

`@capacitor/ios` 的 pod 是 `:path => '../../node_modules/@capacitor/ios'`，
`@capacitor/android` 走 `project(':capacitor-android')`——**版本取自 node_modules，但原生工程里
的锁文件还是旧的**：

```
ios/App/Podfile.lock:  - Capacitor (6.2.0)   <- 仍旧
                       - CapacitorCordova (6.2.0)
```

只要不重新 sync，iOS/Android 包里编译进去的还是 6.2.0 的脆弱原生代码，lockfile 修了等于没修。

```bash
npm run ios:sync       # 需要 CocoaPods / Xcode
npm run android:sync   # 需要 JDK / Android SDK
```

这两步会改动入库的 `ios/App/Podfile.lock`、`android/` 工程文件，且本机环境不一定齐，
**本次没有擅自跑**，等确认后单独执行 + 重新出包验证。

---

## 5. 可选项：把 77 这个噪音本身关掉

如果不打算短期动依赖，只是不想每次推送都被提示，可以二选一（都需要仓库权限，Web UI 操作）：

- **逐条 dismiss**：Security → Dependabot → 选中 → `Dismiss alert` → 理由选
  `No bandwidth to fix / Risk is tolerable`，可留备注「dev-only toolchain, tracked in
  docs/dependency-audit.md」。
- **整体关掉告警**：Settings → Code security → Dependabot alerts → Disable。
  代价是以后真的出现 §2.1 那种运行时 critical 也不会通知——**不推荐**。

建议：保留告警，只 dismiss 掉 §3 那 5 个（它们有明确理由），并先按 §4 把 Capacitor 补齐。
