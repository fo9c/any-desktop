#!/usr/bin/env node
// 用法：node scripts/bump-version.mjs 0.1.1
// 同时修改 package.json、src-tauri/tauri.conf.json、src-tauri/Cargo.toml 的版本号。
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const next = process.argv[2];

if (!next || !/^\d+\.\d+\.\d+$/.test(next)) {
  console.error("用法：node scripts/bump-version.mjs <主版本.次版本.修订号>，例如 0.1.1");
  process.exit(1);
}

const pkgPath = join(root, "package.json");
const confPath = join(root, "src-tauri", "tauri.conf.json");
const cargoPath = join(root, "src-tauri", "Cargo.toml");

const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const prev = pkg.version;

// package.json（版本号唯一来源）
pkg.version = next;
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");

// tauri.conf.json
const conf = JSON.parse(readFileSync(confPath, "utf8"));
conf.version = next;
writeFileSync(confPath, JSON.stringify(conf, null, 2) + "\n");

// Cargo.toml：只替换 [package] 段里的 version
const cargo = readFileSync(cargoPath, "utf8");
const re = /(\[package\][^[]*?\nversion\s*=\s*")[^"]*(")/;
if (!re.test(cargo)) {
  console.error("Cargo.toml 中没有找到 [package] 的 version 字段");
  process.exit(1);
}
writeFileSync(cargoPath, cargo.replace(re, `$1${next}$2`));

console.log(`版本号：${prev} → ${next}`);
console.log("  package.json");
console.log("  src-tauri/tauri.conf.json");
console.log("  src-tauri/Cargo.toml");
