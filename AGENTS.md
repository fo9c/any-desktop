# Any（工具台）与 Annie · 跨 Agent 开发规范

用户说「Annie 项目」「Any」「工具台」时，先从这里定位任务。Any 是一款 macOS 桌面工具集，Annie 是启动后首先看到的 AI 助手。用户常用 Annie 指整个项目。按具体需求定位模块，例如「Annie 的 X 采集」应改采集工具，「Annie 的回答」才从对话模块入手。

## 接手时先做什么

1. 唯一源码是 ~/Downloads/工具台/app。若从工具台目录进入，先进入 app。下文路径均相对 app。确认 package.json、src/core/registry.ts 和 src-tauri/tauri.conf.json 存在。不要从同名目录、安装包或源码压缩包另起工程。
2. 先读相关模块的 manifest、界面和服务，再确定最小改动范围。检查当前文件和其他人正在做的改动；没有 Git 记录时也不要假设目录干净。切换 Agent 后以磁盘上的最新内容为准。避免同时写同一文件或并发发布，遇到冲突先保留现场。
3. 改界面前先读 DESIGN.md，按其中的布局规范设计和验收。品牌原稿在 ../设计稿/any-品牌-电光蓝/，图标来自 any-图标-macOS-1024.png。沿用现有交互、组件和命名。

## 功能地图

前端是 React、TypeScript 和 Vite，桌面层是 Tauri 2 和 Rust。模块注册、首页和视图映射看 src/core/registry.ts，页面在 src/modules/，后端在 src-tauri/src/services/。

- Annie（quick-ask）负责对话、附件、模型调用、工具执行和生成文件。View.tsx 管交互，agent.ts 管模型与工具循环，ask.rs 准备上下文并执行工具。模型设置见 src/core/ModelServicePanel.tsx。真实 API Key 留在 Rust 侧，保持前端占位和请求地址限制。
- 采集工具（collector）统一入口，X、哔哩哔哩、抖音、YouTube 分别关注 collector.rs、bili.rs、douyin.rs、youtube.rs 及对应子模块。排查时区分链接解析、媒体下载和本地缓存。
- 图片工具（image）包括格式转换、文字识别和抠图，相关目录有 imgconv、imgtool、ocr、matte。
- 账号（ledger）、订阅（subscriptions）、汇率计算（fx）、网络（netwatch）、授权签发（license）各自独立。按需求进入对应目录，避免跨模块重写。

## 文件与数据边界

- 共用现有源码、pnpm 锁文件、node_modules、dist 和 src-tauri/target。不要为不同 Agent 创建项目副本、工作树、版本目录、独立依赖树或额外的交接文档。保留必要源码和回归测试。临时截图、日志、脚本用系统临时目录，完成后只清理自己生成的临时文件。
- ../版本、../设计稿、../负担测试 保持原有用途。不要往桌面、下载根目录或其他项目散放文件。不要自动初始化 Git、修改全局工具设置或清理已有文件。
- 开发业务数据在 .devdata/，正式数据在 ~/Library/Application Support/dev.fo9c.gongjutai/，正式应用在 /Applications/Any.app。保留旧标识 dev.fo9c.gongjutai，避免应用切换数据目录。测试使用隔离样本，禁止用正式数据做重置、迁移或覆盖测试。
- 不把私钥、令牌、个人数据或开发数据库发给模型、写入日志或随源码交付。license.rs 已改为运行时按需加载签发私钥（优先读环境变量 ANY_LICENSE_SIGNING_KEY_PATH，其次读数据目录下的 config/license-signing-private.pem），无编译期外部私钥依赖；未配置私钥时仅禁用签发功能，验签与打包不受影响。含密钥的配置文件不得随源码交付或公开分发。

## 开发、验证与发布

- 在 app 下执行。pnpm dev 仅启动网页前端，pnpm tauri dev 用于桌面联调。修改前端执行 pnpm build，修改后端可运行 cargo test --manifest-path src-tauri/Cargo.toml --lib 并按模块筛选。按变更验证正常和失败路径，界面改动检查实际渲染。未运行的检查明确注明。
- 普通开发不自动改版本、发布或替换已安装应用。明确要求发布时，先核对版本号和脚本影响。按需用 node scripts/bump-version.mjs X.Y.Z 同步版本。每次推送新版本 Tag 触发 GitHub Actions 双端自动构建的同时，**同步在本地立即打包最新 macOS `.app`（`pnpm tauri build --bundles app`），退出旧进程、替换 `/Applications/Any.app` 并立即重新启动**，让本机不等云端构建就能马上切到最新版。pnpm release 会清空并重建当前主版本的发布目录，执行前确认其中没有无关文件。pnpm install-app 会退出并替换应用。安装后检查版本、签名、启动和目标功能，保留用户配置。
- 完成时用中文简述改动、验证、遗留问题及是否已安装。让下一个 Agent 能从当前源码继续，不默认生成报告。长期约定只维护 app/AGENTS.md，其他入口仅引用它。
