#!/usr/bin/env node
/**
 * 一键同步版本号
 *
 * 为什么需要它：这个项目的版本号散落在 5 个地方，手工改极容易漏，
 * 而且漏了不会报错——只会让用户看到过期信息（设置页曾写死 1.1.0 一直没改），
 * 或者让 App Store / AltStore 显示错版本。
 *
 *   package.json                     version
 *   package-lock.json                version + packages[""].version（只这两处！）
 *   ios/App/App.xcodeproj            MARKETING_VERSION + CURRENT_PROJECT_VERSION
 *   android/app/build.gradle         versionName + versionCode
 *
 * ⚠️ package-lock.json 里每个依赖也带 "version" 字段。曾经用全局字符串替换
 *    `"version": "1.4.0"` → `"1.4.1"`，把 node_modules/loose-envify 与
 *    react-image-magnifiers 的版本号一起改了（resolved 却仍指向旧 tgz）。
 *    所以这里只改「文件开头两处」与「packages[""] 那一处」，逐行定位，绝不全局替换。
 *
 * 用法：
 *   node scripts/bump-version.mjs 1.5.0
 *   node scripts/bump-version.mjs 1.5.0 --build 5     # 显式指定构建号
 *   node scripts/bump-version.mjs 1.5.0 --dry-run
 */
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const buildFlagIndex = args.indexOf('--build');
const explicitBuild = buildFlagIndex >= 0 ? Number(args[buildFlagIndex + 1]) : null;
const version = args.find((arg) => /^\d+\.\d+\.\d+$/.test(arg));

if (!version) {
  console.error('用法: node scripts/bump-version.mjs <x.y.z> [--build N] [--dry-run]');
  process.exit(1);
}

const changes = [];
const record = (file, label, from, to) => {
  if (String(from) === String(to)) return;
  changes.push({ file, label, from, to });
};

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const write = (rel, content) => {
  if (dryRun) return;
  fs.writeFileSync(path.join(root, rel), content);
};

/* ---------------- package.json ---------------- */

const pkgPath = 'package.json';
const pkg = JSON.parse(read(pkgPath));
record(pkgPath, 'version', pkg.version, version);
pkg.version = version;
write(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);

/* ---------------- package-lock.json ---------------- */
// ⚠️ 这里**绝不能** JSON.parse + JSON.stringify 重写整个文件。
// 这个 lockfile 是 6 空格缩进（npm 默认 2 空格之外的旧格式），
// 重写会把全文缩进改掉，产生上万行与版本号无关的 diff。
// 改成行级替换，只动「最外层 version」与「packages[""] 里的 version」两行。

const lockPath = 'package-lock.json';
const lockLines = read(lockPath).split('\n');
let lockVersionDone = false;
let lockRootVersionDone = false;
let inRootPackage = false;

for (let i = 0; i < lockLines.length; i += 1) {
  const line = lockLines[i];
  // 进入 / 离开 packages[""] 块：它紧跟在 "packages": { 之后，键是 ""
  if (!inRootPackage && /^\s*""\s*:\s*\{\s*$/.test(line)) {
    inRootPackage = true;
    continue;
  }
  if (inRootPackage && /^\s*\}\s*,?\s*$/.test(line)) {
    inRootPackage = false;
    continue;
  }

  if (!lockVersionDone && /^\s{0,8}"version":\s*"[^"]*",?\s*$/.test(line)) {
    // 最外层 version（缩进 6，出现在 name/lockfileVersion 之间）
    record(lockPath, 'version', /"version":\s*"([^"]*)"/.exec(line)[1], version);
    lockLines[i] = line.replace(/"version":\s*"[^"]*"/, `"version": "${version}"`);
    lockVersionDone = true;
    continue;
  }

  if (inRootPackage && !lockRootVersionDone && /"version":\s*"[^"]*"/.test(line)) {
    record(lockPath, 'packages[""].version', /"version":\s*"([^"]*)"/.exec(line)[1], version);
    lockLines[i] = line.replace(/"version":\s*"[^"]*"/, `"version": "${version}"`);
    lockRootVersionDone = true;
  }
}

if (!lockVersionDone || !lockRootVersionDone) {
  console.error(
    `⚠️  lockfile 定位失败（version: ${lockVersionDone}, packages[""]: ${lockRootVersionDone}），请手动检查`,
  );
}
write(lockPath, lockLines.join('\n'));

/* ---------------- iOS ---------------- */
// Info.plist 用的是 $(MARKETING_VERSION) / $(CURRENT_PROJECT_VERSION)，
// 真正的值只在 pbxproj 里，Debug 与 Release 各一份，必须两处都改。

const pbxPath = 'ios/App/App.xcodeproj/project.pbxproj';
let pbx = read(pbxPath);
const marketingMatches = [...pbx.matchAll(/MARKETING_VERSION = ([^;]+);/g)].map((m) => m[1]);
const buildMatches = [...pbx.matchAll(/CURRENT_PROJECT_VERSION = ([^;]+);/g)].map((m) => m[1]);
const currentBuild = buildMatches.length ? Number(buildMatches[0]) : 1;
const nextBuild = explicitBuild || currentBuild + 1;

if (marketingMatches.length !== 2) {
  console.error(
    `⚠️  pbxproj 里 MARKETING_VERSION 出现 ${marketingMatches.length} 次，预期 2 次（Debug/Release）`,
  );
}
record(
  pbxPath,
  `MARKETING_VERSION ×${marketingMatches.length}`,
  marketingMatches.join('/'),
  version,
);
record(
  pbxPath,
  `CURRENT_PROJECT_VERSION ×${buildMatches.length}`,
  buildMatches.join('/'),
  nextBuild,
);
pbx = pbx
  .replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${version};`)
  .replace(/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${nextBuild};`);
write(pbxPath, pbx);

/* ---------------- Android ---------------- */

const gradlePath = 'android/app/build.gradle';
let gradle = read(gradlePath);
const gradleCode = /versionCode (\d+)/.exec(gradle);
const gradleName = /versionName "([^"]+)"/.exec(gradle);
const currentCode = gradleCode ? Number(gradleCode[1]) : 1;
const nextCode = explicitBuild || currentCode + 1;
record(gradlePath, 'versionName', gradleName ? gradleName[1] : '(缺失)', version);
record(gradlePath, 'versionCode', currentCode, nextCode);
gradle = gradle
  .replace(/versionCode \d+/, `versionCode ${nextCode}`)
  .replace(/versionName "[^"]+"/, `versionName "${version}"`);
write(gradlePath, gradle);

/* ---------------- 报告 ---------------- */

if (!changes.length) {
  console.log(`版本号已经是 ${version}（构建号 ${nextBuild}），无需改动。`);
  process.exit(0);
}

console.log(`${dryRun ? '[dry-run] ' : ''}版本 → ${version}（构建号 ${nextBuild}）\n`);
for (const item of changes) {
  console.log(`  ${item.file}`);
  console.log(`    ${item.label}: ${item.from} → ${item.to}`);
}
console.log(`
提示：
  - altstore/source.json 由 CI 在发版时自动写入，不要手改
  - 发版：git tag v${version} && git push origin v${version}
  - 设置页版本号来自构建时注入（src/utils/version.js），无需手动同步`);
