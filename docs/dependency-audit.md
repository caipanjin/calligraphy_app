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
| critical 的 Capacitor | `@capacitor/{android,ios}@6.2.0` 中招  | 已 `cap sync`，原生工程编译进 `6.2.4`                          |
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

## 4. `cap sync`：已执行，并顺手发现三个插件从未接上

`@capacitor/ios` 的 pod 是 `:path => '../../node_modules/@capacitor/ios'`，
`@capacitor/android` 走 `project(':capacitor-android')`——**版本取自 node_modules，原生工程里的
锁文件不跟着变**。所以 lockfile 修到 6.2.4 后必须重新 sync，否则编进包里的还是 6.2.0。

已执行（Xcode 27.2 / CocoaPods 1.16.2 / JDK 17 / Android SDK 均就位）：

```bash
npm run ios:sync       # -> Capacitor / CapacitorCordova 6.2.0 => 6.2.4
npm run android:sync
```

### 4.1 意外发现：原生工程里的插件接线是残缺的

`cap sync` 的 diff 暴露了一个跟漏洞无关、但更影响用户的问题：**入库的原生工程比
`package.json` 落后，有三个插件从没接上**。

| 平台    | 同步前已接                            | 缺的                             |
| ------- | ------------------------------------- | -------------------------------- |
| iOS     | Capacitor / Cordova / App / Clipboard | **Filesystem、Share**            |
| Android | 只有 Capacitor / App                  | **Clipboard、Filesystem、Share** |

后果不是报错，是**静默降级**——两处调用都是 `try/catch` 兜底，插件不存在时抛的错被吞掉：

- `src/utils/backup.js:195` `shareBackupFile()` → catch 返回 `false`，
  `App.jsx:372` 转 `downloadBackupFile()`（Blob 下载）。而 Capacitor 的 WKWebView / Android
  WebView 里 `<a download>` 基本不生效 → **原生端「导出备份」等于没反应**。
  这是「纯本地应用的生命线」（该文件头注释原话），换机/重装就全丢。
- `src/utils/clipboardDetect.js:71` `Clipboard.read()` → catch 返回空 →
  Android 上「从剪贴板识别导入」永远不触发。

同步后 `android/app/capacitor.build.gradle`、`android/capacitor.settings.gradle`、
`ios/App/Podfile` 都补齐了这三个插件。**这属于功能修复，建议单独出包验证导出备份与剪贴板导入。**

> 待验证：本次只跑了 `cap sync`，没有跑 `./gradlew assembleDebug` 和 `xcodebuild`，
> 原生编译未实测。

---

## 5. 可选项：把 77 这个噪音本身关掉

如果不打算短期动依赖，只是不想每次推送都被提示，可以二选一（都需要仓库权限，Web UI 操作）：

- **逐条 dismiss**：Security → Dependabot → 选中 → `Dismiss alert` → 理由选
  `No bandwidth to fix / Risk is tolerable`，可留备注「dev-only toolchain, tracked in
  docs/dependency-audit.md」。
- **整体关掉告警**：Settings → Code security → Dependabot alerts → Disable。
  代价是以后真的出现 §2.1 那种运行时 critical 也不会通知——**不推荐**。

建议：保留告警，只 dismiss 掉 §3 那 5 个（它们有明确理由）。

---

> 上述原生接线与 Capacitor 6.2.4 已随 **v1.7.1**（2026-12-02）发布；真机需重点复测
> 「导出备份 → 存到文件」与 Android「从剪贴板识别导入」。

---

## 6. 2026-12-10 后续：Capacitor 8 + overrides，告警清零

用户要求处理 Security → Dependabot 页面。GitHub 安全页对未登录抓取返回 404、API 401，
以本地 `npm audit` 为准，仍是 §3 的 5 条（全在 `@capacitor/cli` 链）。

**结论：不做 cli@9，改走 Capacitor 8 全套升级 + 一处 npm override。**

| 项 | 结果 |
| --- | --- |
| Capacitor npm 包 | `cli/core/android/ios 8.6.3`，`app 8.1.2`、`clipboard 8.0.1`、`filesystem 8.1.6`、`share 8.0.3` |
| `package.json` | 加 `overrides.@capacitor/cli.tar = ^8.1.6`（CLI 8 自带 `tar@^7.5.x` 仍被 audit 判高危） |
| `npm audit` | **5 → 0** |
| 验证 | `npm test` 全绿、`npm run build` 成功、`npx cap doctor` 三项版本一致、`npx cap sync android` 成功 |
| Android | `JAVA_HOME` 指向 JDK 23 时 `./gradlew assembleDebug` BUILD SUCCESSFUL（默认 JDK 17 不行，Capacitor 8 生成 `sourceCompatibility VERSION_21`） |
| iOS | 部署目标 13→15；Podfile 同步；按 8.5+ 新增 `SceneDelegate.swift`、Info.plist scene manifest、AppDelegate 钩子；`npx cap sync ios` 的 copy/update 成功，**仅 pod install 因本机 CocoaPods CDN SSL 失败**（构建机联网可解） |

原生工程改动：

- iOS：`IPHONEOS_DEPLOYMENT_TARGET=15.0`、Podfile `platform :ios, '15.0'`、
  `SceneDelegate.swift` 注册进 pbxproj、`Info.plist` 加 `UIApplicationSceneManifest`、
  `AppDelegate` 加 `configurationForConnecting` 钩子。
- Android：minSdk 24 / compile+target 36、AGP 8.13.0、google-services 4.4.4、
  Gradle wrapper 8.14.3、androidx 变量全量更新、`AndroidManifest` 的 `configChanges` 加 `density`、
  `namespace =` / `compileSdk =` / `ignoreAssetsPattern =` 新语法（`cap sync android` 自动生成
  `capacitor.build.gradle` 的 Java 21 兼容级别）。
- CI：`release-ipa.yml` 的 runner 从 `macos-15`（Xcode 16，不满足 Capacitor 8 的 Xcode 26+）
  改为 `xcode-27`；IPA 元数据里的 `minOSVersion` 兜底从 13.0 改为 15.0。
- 新增 `.github/dependabot.yml`：npm 与 github-actions 每周一 04:00（Asia/Shanghai）自动开更新 PR。

⚠️ 首台构建机/真机需重点回归：iOS 冷启动、前后台 pause/resume、`calligraphy://` 深链冷/热启动，
以及 Android「导出备份」「剪贴板识别导入」。
