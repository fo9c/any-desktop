#!/usr/bin/env node
// pnpm release：构建 → 覆盖当前主版本文件夹 版本/vN/ → 源码快照 → 删除 bundle → 打印清单。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(join(dirname(fileURLToPath(import.meta.url)), ".."));
const versionsRoot = resolve(root, "..", "版本");
const bundleDir = join(root, "src-tauri", "target", "release", "bundle");

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", cwd: root, ...opts });
  if (r.status !== 0) {
    console.error(`命令失败：${cmd} ${args.join(" ")}（退出码 ${r.status}）`);
    process.exit(r.status ?? 1);
  }
}

// a. 版本号与主版本
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const major = version.split(".")[0];
const majorDir = join(versionsRoot, `v${major}`);
console.log(`\n== 发布 ${version}（主版本 v${major}）`);

// b. 构建
run("pnpm", ["tauri", "build", ...(process.platform === "darwin" ? ["--bundles", "app"] : process.platform === "win32" ? ["--bundles", "nsis"] : [])]);

const productName = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8")).productName;
const builtApp = join(bundleDir, "macos", `${productName}.app`);
if (!existsSync(builtApp)) {
  console.error(`没有找到构建产物：${builtApp}`);
  process.exit(1);
}

// c. 只清空 版本/vN/ 里面的东西
if (resolve(majorDir, "..") !== versionsRoot) throw new Error("主版本目录路径异常");
mkdirSync(majorDir, { recursive: true });
for (const name of readdirSync(majorDir)) {
  rmSync(join(majorDir, name), { recursive: true, force: true });
}

// d. 只存压缩包，不在 版本/ 里留解压的 .app（否则聚焦搜索和启动台会多出一个工具台）。
//    包内是 工具台.app，版本号只写在压缩包文件名上；ditto 保留签名、扩展属性和符号链接。
const appOut = join(majorDir, `${productName}-${version}.app.zip`);
run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", builtApp, appOut]);

// e. 源码快照
const zipOut = join(majorDir, `源码-${version}.zip`);
const excludes = [
  ".git/*", "*/.git/*",
  "node_modules/*", "*/node_modules/*",
  "dist/*",
  "src-tauri/target/*",
  "src-tauri/gen/*",
  ".devdata/*",
  "tsconfig.tsbuildinfo",
  ".DS_Store", "*/.DS_Store",
];
run("zip", ["-r", "-q", "-y", zipOut, ...readdirSync(root).filter((n) => ![".git", "node_modules", "dist", ".devdata", "tsconfig.tsbuildinfo", ".DS_Store"].includes(n)), "-x", ...excludes]);

// f. 删除 bundle（只删 bundle，保留编译缓存）
rmSync(bundleDir, { recursive: true, force: true });

// g. 打印 版本/ 下所有文件与大小
function sizeOf(p) {
  const st = lstatSync(p);
  if (!st.isDirectory()) return st.size;
  return readdirSync(p).reduce((s, n) => s + sizeOf(join(p, n)), 0);
}
function fmt(n) {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}
console.log(`\n== 版本目录：${versionsRoot}`);
for (const v of readdirSync(versionsRoot).sort()) {
  const vDir = join(versionsRoot, v);
  if (!statSync(vDir).isDirectory()) continue;
  for (const f of readdirSync(vDir).sort()) {
    const p = join(vDir, f);
    console.log(`${fmt(sizeOf(p)).padStart(10)}  ${p}`);
  }
}
