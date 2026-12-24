#!/usr/bin/env node
// pnpm install-app：退出正在运行的 Any（及改名前的工具台）→ 删除 /Applications 里的旧包 → 把当前主版本的压缩包直接解压到 /Applications。
// 电脑上只保留 /Applications 里这一个可运行的 Any，版本目录只存压缩包。
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(join(dirname(fileURLToPath(import.meta.url)), ".."));
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const productName = JSON.parse(readFileSync(join(root, "src-tauri", "tauri.conf.json"), "utf8")).productName;
const majorDir = resolve(root, "..", "版本", `v${version.split(".")[0]}`);

const apps = existsSync(majorDir) ? readdirSync(majorDir).filter((n) => n.endsWith(".app.zip")) : [];
if (apps.length !== 1) {
  console.error(`${majorDir} 里应当恰好有 1 个 .app.zip，实际 ${apps.length} 个。先运行 pnpm release。`);
  process.exit(1);
}
const src = join(majorDir, apps[0]);
const dest = `/Applications/${productName}.app`;

// 改名前叫「工具台」：旧的那份一起退出并删掉，电脑上只留一个
for (const name of new Set([productName, "工具台"])) {
  if (!existsSync(`/Applications/${name}.app`)) continue;
  spawnSync("osascript", ["-e", `quit app "${name}"`], { stdio: "inherit" });
  rmSync(`/Applications/${name}.app`, { recursive: true, force: true });
}
const r = spawnSync("ditto", ["-x", "-k", src, "/Applications"], { stdio: "inherit" });
if (!existsSync(dest)) {
  console.error(`解压后没有找到 ${dest}`);
  process.exit(1);
}
if (r.status !== 0) process.exit(r.status ?? 1);
console.log(`已安装：${src} → ${dest}`);
