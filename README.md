<div align="center">

<picture>
  <img src="./docs/hero-banner.svg" alt="Any Desktop — Personal AI-Native Desktop Operating Surface" width="100%" />
</picture>

<br/>

<p>
  <a href="https://github.com/fo9c/any-desktop/releases/latest">
    <img src="https://img.shields.io/github/v/release/fo9c/any-desktop?style=flat-square&color=0a84ff&label=Release" alt="Latest Release"/>
  </a>
  <a href="https://github.com/fo9c/any-desktop/actions/workflows/release.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/fo9c/any-desktop/release.yml?style=flat-square&label=macOS%20%26%20Windows%20CI" alt="Build Status"/>
  </a>
  <img src="https://img.shields.io/badge/Tauri%202-Rust-orange?style=flat-square" alt="Tauri 2 + Rust"/>
  <img src="https://img.shields.io/badge/React%2018-TypeScript-3178c6?style=flat-square" alt="React 18 + TypeScript"/>
  <img src="https://img.shields.io/badge/Architecture-AI--Native%20%2F%20Agent--Ready-bf5af2?style=flat-square" alt="Agent-Ready"/>
  <img src="https://img.shields.io/badge/Data-Local--First%20%26%20E2E%20LAN-30d158?style=flat-square" alt="Local-First"/>
</p>

<p>
  <b>Any</b> 是一个<b>个人全能型、本地优先、面向 AI Agent 协同自由开发的原生桌面工作台</b>。<br/>
  它把 Apple 级 Liquid Glass 视觉语言、标准化组件契约与 12MB Rust 原生内核融合为一套可无限生长的个人桌面操作系统。
</p>

<p>
  <a href="#-为什么是-any">核心理念</a> ·
  <a href="#%EF%B8%8F-原生系统架构">原生系统架构</a> ·
  <a href="#-面向-agent-的标准化设计协议">Agent 协作协议</a> ·
  <a href="#-全能模块矩阵">模块矩阵</a> ·
  <a href="#-双端原生能力对齐">双端对齐</a> ·
  <a href="#-快速开始">快速开始</a>
</p>

</div>

---

## ✨ 为什么是 Any？

桌面端不缺笨重的 Electron 套件，也不缺零散的单功能小工具。**Any** 的定位从第一天起就不同：

- **💎 原生轻量，拒绝臃肿**：基于 **Tauri 2 + Rust** 构建，macOS 安装包仅 **~12 MB**，无常驻重后台、无内存膨胀，启动与切换如系统原生应用般利落。
- **🤖 为 AI Agent 自由开发而生（Agent-Native Architecture）**：仓库内置完整的 **`AGENTS.md` + `DESIGN.md` + `tokens.css` + 声明式模块注册表**。无论是 Claude Code、Codex、Cursor 还是 Antigravity，接手代码后都能严格遵循同一套设计语言与工程边界，几分钟内为你长出一个带原生视觉、快捷键与跨端同步的新模块——**绝不跑偏、绝不破坏一体性**。
- **🎨 统一的 Liquid Glass 图形语言**：统一无缝画布、连续曲率 Squircle 容器、悬浮液体玻璃侧栏、渐进模糊顶栏与菜单栏 Popover，浅色/深色双模自动对齐，macOS 与 Windows 保持一致的高级克制美感。
- **🔒 本地优先，零云端依赖**：所有数据落盘于本地 SQLite（WAL 模式），API Key 严格隔离在 Rust 侧不暴露给前端；局域网内通过 **X25519 + ChaCha20-Poly1305** 端到端加密自动发现、实时同步数据，并内置 LocalSend 式快传与手机扫码 Web 桥接。

---

## 🏛️ 原生系统架构

Any 采用严格的 **四层解耦架构**：上层面向人类与 Agent 提供标准化 UI 契约，底层通过 Rust 桥接 macOS 与 Windows 各自最优的系统原生能力。

<div align="center">
  <img src="./docs/architecture-overview.svg" alt="Any Native System Architecture" width="100%" />
</div>

### 架构核心设计

| 层级 | 职责 | 关键实现 |
| :--- | :--- | :--- |
| **1. 标准化图形外壳** | 全窗统一底板、Liquid Glass 悬浮侧栏、渐进模糊顶栏、LRU 6 页常驻保活、菜单栏原生 Popover | `src/App.tsx` · `src/core/Sidebar.tsx` · `src/ui/` · `src/styles/tokens.css` |
| **2. 可插拔模块生态** | 每个工具都是独立子目录，通过声明式 `manifest.ts` 接入侧栏分组、状态指示、搜索别名与托盘入口 | `src/core/registry.ts` · `src/modules/*` |
| **3. 双端原生内核** | 对前端暴露统一 Tauri Command；Rust 编译期按目标平台路由至 Apple 原生框架或 Windows 独立推理/多媒体引擎 | `src-tauri/src/services/*` · `xcache://` 异步协议 |
| **4. 本地数据与 P2P 网络** | 单文件 SQLite WAL 自动增量迁移 + 局域网 UDP/TCP 自发现 + 端到端加密数据同步与文件互传 | `storage.rs` · `lan.rs` · `lan_sync.rs` · `lan_web.rs` |

---

## 🤖 面向 Agent 的标准化设计协议

Any 不只是一个成品软件，更是一套**可以由你和 AI Agent 持续共同演化的个人图形化系统底座**。

```mermaid
flowchart LR
    A["💡 你的自然语言需求<br/>(新增工具 / 迭代交互)"] --> B["📖 规范协议层<br/>AGENTS.md · DESIGN.md<br/>tokens.css · tailwind.config.js"]
    B --> C["🧩 声明式模块脚手架<br/>src/modules/&lt;name&gt;/<br/>manifest.ts + View.tsx"]
    B --> D["🦀 Rust 原生能力层<br/>src-tauri/src/services/<br/>Tauri Command + SQLite"]
    C --> E["🔌 注册接入<br/>src/core/registry.ts"]
    D --> E
    E --> F["✨ 自动继承整套系统能力<br/>Liquid Glass 外壳 · 浅/深双模<br/>LRU 常驻 · 局域网加密同步 · 双端构建"]

    style A fill:#0a84ff22,stroke:#0a84ff,color:#fff
    style B fill:#bf5af222,stroke:#bf5af2,color:#fff
    style C fill:#30b0c722,stroke:#30b0c7,color:#fff
    style D fill:#ff9f0a22,stroke:#ff9f0a,color:#fff
    style E fill:#30d15822,stroke:#30d158,color:#fff
    style F fill:#0a84ff33,stroke:#409cff,color:#fff
```

### 为什么 Agent 在 Any 里写出的界面不会“东拼西凑”？

1. **单一语义令牌源（`src/styles/tokens.css` + `tailwind.config.js`）**
   - 颜色（`--bg`、`--bg-sub`、`--text`、`--accent`、`--series-1..6`）、字阶、圆角与间距全部收口到 CSS 变量，Tailwind 禁用随意裸写色值，保证任何新模块天然适配浅色/深色模式。
2. **统一页面骨架（`src/ui/PageLayout.tsx` + `Squircle.tsx`）**
   - 所有模块共享统一顶栏留白、左右边距、最大内容宽度与滚动渐进模糊顶栏；连续曲率容器 `Squircle` 统一圆角质感。
3. **三步扩展一个全新的原生模块**

```ts
// 1. 定义模块清单：src/modules/my-tool/manifest.ts
import type { ModuleDef } from "../../core/types";

export const myToolModule: ModuleDef = {
  id: "my-tool",
  title: "我的新工具",
  icon: "Sparkles",
  group: "tools",          // 自动归入侧边栏「工具」分组
  view: "custom",
};
```

```ts
// 2. 在 src/core/registry.ts 注册清单与视图映射
// 3. 如需系统原生能力 / 本地存储，在 src-tauri/src/services/ 新增 Rust 服务并注册 Command
//    → 自动拥有：侧栏搜索、LRU 保活、菜单栏入口、深浅双模与双端 CI 打包
```

---

## 🧩 全能模块矩阵

| 分组 | 模块 | 核心能力 |
| :--- | :--- | :--- |
| **首页** | **Annie AI** | 多模型 OpenAI 兼容对话、流式思考时间线、MCP 工具调用、联网搜索、文件/图片附件、API Key 纯 Rust 侧隔离 |
| **资产** | **订阅管理** | 续费地平线时间轴、多币种实时折合人民币、周期进度与续费历史、**作废归档（不计费不提醒）**、卡片直达管理 |
| **资产** | **账号保险箱** | 邮箱/手机号/社交账号身份关联、一键悬浮复制、附件与纯文本凭据加密管理、全局即时检索 |
| **工具** | **全平台采集** | X (Twitter) 多线路容错解析、B 站、抖音、YouTube 视频/图文/GIF 无水印采集，大图 Lightbox 一键直达媒体处理 |
| **工具** | **统一媒体工作台** | 拖入/粘贴自动分流：**AI 抠图**（含动图去底）、**离线 OCR 识字**、**格式转换**（JPG/PNG/WebP/HEIC/AVIF + 去 GPS）、**视频无损快剪 & 转 GIF**、空格键快速放大预览与原图对比 |
| **工具** | **实时汇率** | 0ms 缓存秒开、常用双币快捷换算、历史趋势查看 |
| **设备** | **局域网互联 & 快传** | 同网段自动发现与指纹信任配对、LocalSend 式零压缩文件/截图/剪贴板互传、离线重发队列、**手机扫码免安装 Web 互传**、数据库端到端加密自动同步 |
| **监控** | **网络监控** | 直连 / 国内 / 海外三线实时延迟与丢包监测、30 分钟趋势图与环境识别 |
| **系统** | **菜单栏 Bento 面板** | 剪贴板链接一键采集、局域网快捷发剪贴板、汇率速览、临期订阅提醒、近 30 分钟延迟曲线、一句话直问 Annie |

---

## 💻 双端原生能力对齐

一套仓库同时编译 **macOS (Apple Silicon)** 与 **Windows (x64 NSIS)**，核心能力在两端各自调用最轻、最快的本地原生方案：

| 能力 | macOS 原生实现 | Windows 原生实现 |
| :--- | :--- | :--- |
| **窗口与托盘** | `NSPopover` 原生毛玻璃面板 + Liquid Glass 侧栏 | 无边框圆角窗口 + Win32 命名互斥单实例锁（杜绝更新双托盘图标） |
| **AI 抠图 / 离线 OCR** | Apple `Vision` 系统框架（0 额外下载） | 本地 `ONNX Runtime` 按需一键下载（`RMBG-1.4` + `PP-OCRv4`） |
| **视频无损剪辑 & 转 GIF** | Apple `AVFoundation` 原生硬件编解码 | 按需一键下载独立 `FFmpeg`，完全离线运行 |
| **图片编解码** | Apple `ImageIO` + `libwebp` | Rust `image` + `libwebp` 跨平台原生编解码 |
| **应用更新** | GitHub Releases + Ed25519 签名校验 + 后台静默自动下载与一键重启 | 同套静默自动下载 + NSIS 无感覆盖更新 |

---

## 🚀 快速开始

### 环境要求
- **Node.js** `>= 20` & **pnpm** `>= 9`
- **Rust** `stable`（通过 `rustup` 安装）
- macOS 需要 Xcode Command Line Tools；Windows 需要 MSVC Build Tools & WebView2

### 本地开发

```bash
# 1. 克隆仓库
git clone https://github.com/fo9c/any-desktop.git
cd any-desktop

# 2. 安装前端依赖
pnpm install

# 3. 启动完整 Tauri 桌面热重载开发
pnpm tauri dev
```

### 验证与打包

```bash
# 前端类型检查与构建
pnpm build

# Rust 后端单元测试（含加密同步、订阅迁移等测试）
cargo test --manifest-path src-tauri/Cargo.toml --lib

# 打包本地桌面应用
pnpm tauri build
```

### 双端自动发布

推送任意 `v*` 标签（如 `git tag v0.43.3 && git push origin v0.43.3`），GitHub Actions 会自动并行构建 macOS 与 Windows 安装包、生成 Ed25519 更新签名并发布到 [GitHub Releases](https://github.com/fo9c/any-desktop/releases)，客户端后台将自动静默拉取并提示一键重启升级。

---

## 📂 项目目录导览

```text
any-desktop/
├── AGENTS.md                 # AI Agent 跨会话开发规范与功能地图
├── DESIGN.md                 # 视觉与交互设计基线
├── docs/                     # 架构矢量图与展示资产
├── src/
│   ├── App.tsx               # 全窗无缝底板 + LRU 6 页常驻切换器
│   ├── TrayApp.tsx           # 菜单栏 / 托盘 Bento 小组件窗口
│   ├── core/                 # Sidebar (Liquid Glass) · SettingsPage · updaterStore · registry
│   ├── ui/                   # PageLayout · Squircle · CollapsingHeader · Button · OverlayScrollbar
│   ├── styles/               # tokens.css (单一设计令牌源) · index.css
│   └── modules/              # 全部独立业务模块 (quick-ask / subscriptions / ledger / collector / image / vidtrim / lan / fx / netwatch ...)
└── src-tauri/
    └── src/
        ├── lib.rs            # Tauri 2 入口、窗口材质、托盘与 Command 注册
        └── services/         # Rust 原生后端服务 (ask / subs / ledger / lan / lan_sync / lan_web / matte / imgtool / vidtrim / collector / fx / netwatch ...)
```

---

<div align="center">
  <sub>Crafted with Rust, Tauri 2, React &amp; AI Agents · Designed for personal sovereignty and effortless extensibility.</sub>
</div>
