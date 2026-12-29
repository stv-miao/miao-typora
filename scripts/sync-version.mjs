#!/usr/bin/env node
/**
 * 版本号统一同步脚本
 *
 * 唯一真相源：package.json 的 version 字段。
 * 以后升级版本只需修改 package.json 中的 version，然后运行：
 *   pnpm sync-version
 * 或执行任意 dev / build / tauri 命令（已挂载 pre 钩子自动同步）。
 *
 * 同步目标：
 *   - src-tauri/tauri.conf.json   Tauri 应用版本
 *   - src-tauri/Cargo.toml        Rust crate 版本
 *   - src-tauri/Cargo.lock        仅根包 miaoTypora 的版本，不动依赖
 *   - src/components/HelpDialog.vue  关于页显示版本
 *   - run-build.bat               安装包 / 便携包文件名
 *   - doc/快捷键说明文档.md        文档中的版本描述
 *   - README.md                   文档头部的「当前版本」描述
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');
const write = (p, s) => writeFileSync(resolve(root, p), s, 'utf8');

const version = JSON.parse(read('package.json')).version;
if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`[sync-version] package.json 中的版本号无效: ${version}`);
  process.exit(1);
}

const updated = [];
const unchanged = [];

function apply(file, regex, replacement) {
  const before = read(file);
  const after = before.replace(regex, replacement);
  if (after === before) {
    unchanged.push(file);
    return;
  }
  write(file, after);
  updated.push(file);
}

// 1. Tauri 配置（顶层 version 字段，唯一一处）
apply('src-tauri/tauri.conf.json', /("version"\s*:\s*")[^"]+(")/, `$1${version}$2`);

// 2. Cargo.toml [package] 段的 version
apply('src-tauri/Cargo.toml', /(\[package\][\s\S]*?\bversion\s*=\s*")[^"]+(")/, `$1${version}$2`);

// 3. Cargo.lock 中根包 miaoTypora 的版本（严格锚定 name，避免误改依赖）
apply(
  'src-tauri/Cargo.lock',
  /(\[\[package\]\]\r?\nname\s*=\s*"miaoTypora"\r?\nversion\s*=\s*")[^"]+(")/,
  `$1${version}$2`,
);

// 4. 前端关于页版本显示
apply('src/components/HelpDialog.vue', /(<span>版本\s*)[^<]+(<\/span>)/, `$1${version}$2`);

// 5. 打包脚本中的产物文件名（全部出现处）
apply('run-build.bat', /miaoTypora_\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/g, `miaoTypora_${version}`);

// 6. 文档描述
apply('doc/快捷键说明文档.md', /(本项目\s*)\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(\s*版本)/, `$1${version}$2`);

// 7. README 头部「当前版本：**x.y.z**」
apply('README.md', /(当前版本：\*\*)[^*]+(\*\*)/, `$1${version}$2`);

const uniq = (a) => [...new Set(a)];
console.log(`[sync-version] 当前版本: ${version}`);
if (updated.length) console.log(`  已更新: ${uniq(updated).join(', ')}`);
if (unchanged.length) console.log(`  已一致: ${uniq(unchanged).join(', ')}`);
