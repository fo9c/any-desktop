import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const host = process.env.TAURI_DEV_HOST;

/** 仅限 vite dev 生效：带 ?preview=1 打开时注入轻量 Tauri mock，便于浏览器视觉走查（绝不打入生产包） */
function devPreviewMock(): Plugin {
  const script = `<script>
(function () {
  if (!location.search.includes("preview=1") || window.__TAURI_INTERNALS__) return;
  let cbSeq = 1;
  const cbs = {};
  const now = Date.now();
  const sampleImgSvg = "data:image/svg+xml;utf8," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="240" viewBox="0 0 420 240"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#0a84ff"/><stop offset="100%" stop-color="#30d158"/></linearGradient></defs><rect width="420" height="240" rx="12" fill="url(#g)"/><text x="210" y="128" text-anchor="middle" fill="#fff" font-family="sans-serif" font-size="22" font-weight="600">Screenshot Preview 420×240</text></svg>'
  );
  const lanState = {
    self_info: {
      device_id: "mac-1",
      name: "fo9cs-Checkpoint",
      os: "macos",
      fingerprint: "A1B2C3D4E5F6",
      port: 45822,
      local_ips: ["192.168.0.102"],
      discovery_ok: true,
      save_dir: "/Users/fo9c/Downloads",
    },
    config: {
      enabled: true,
      device_name: "fo9cs-Checkpoint",
      auto_accept_trusted: true,
      save_dir: null,
      auto_sync_trusted: true,
      sync_ledger: true,
      sync_subs: true,
      sync_config: true,
    },
    peers: [
      {
        device_id: "win-1",
        name: "DESKTOP-BDG320K",
        os: "windows",
        ip: "192.168.0.101",
        port: 45822,
        known_ips: ["192.168.0.101", "192.168.1.42"],
        fingerprint: "112233445566",
        trusted: true,
        online: true,
        last_seen_ts: now,
        paired_ts: now - 3600000,
      },
      {
        device_id: "mac-2",
        name: "MacBook-Air-Office",
        os: "macos",
        ip: "192.168.0.108",
        port: 45822,
        known_ips: ["192.168.0.108", "10.0.1.24"],
        fingerprint: "AABBCC112233",
        trusted: true,
        online: false,
        last_seen_ts: now - 7200000,
        paired_ts: now - 86400000,
      },
    ],
    pending_pairs: [],
    transfers: [
      {
        id: "t1",
        direction: "receive",
        kind: "text",
        peer_id: "win-1",
        peer_name: "DESKTOP-BDG320K",
        name: "收到一条来自 Windows 的测试消息",
        text: "收到一条来自 Windows 的测试消息，检查深浅色气泡对比度与排版间距",
        path: null,
        preview_path: null,
        is_image: false,
        size: 64,
        transferred: 64,
        speed_bps: 0,
        status: "done",
        error: null,
        ts: now - 180000,
      },
      {
        id: "t2",
        direction: "send",
        kind: "text",
        peer_id: "win-1",
        peer_name: "DESKTOP-BDG320K",
        name: "hello",
        text: "hello，Mac 侧发出测试消息",
        path: null,
        preview_path: null,
        is_image: false,
        size: 24,
        transferred: 24,
        speed_bps: 0,
        status: "done",
        error: null,
        ts: now - 120000,
      },
      {
        id: "t3",
        direction: "receive",
        kind: "file",
        peer_id: "win-1",
        peer_name: "DESKTOP-BDG320K",
        name: "screenshot-2026.png",
        text: null,
        path: "/Users/fo9c/Downloads/screenshot-2026.png",
        preview_path: sampleImgSvg,
        is_image: true,
        size: 382400,
        transferred: 382400,
        speed_bps: 48600000,
        status: "done",
        error: null,
        ts: now - 60000,
      },
      {
        id: "t4",
        direction: "receive",
        kind: "file",
        peer_id: "win-1",
        peer_name: "DESKTOP-BDG320K",
        name: "design-spec-v2.pdf",
        text: null,
        path: "/Users/fo9c/Downloads/design-spec-v2.pdf",
        preview_path: null,
        is_image: false,
        size: 4823400,
        transferred: 4823400,
        speed_bps: 64200000,
        status: "done",
        error: null,
        ts: now - 30000,
      },
    ],
    last_sync: {
      peer_id: "win-1",
      peer_name: "DESKTOP-BDG320K",
      accounts_merged: 5,
      idents_merged: 2,
      files_merged: 1,
      subs_merged: 3,
      configs_merged: 1,
      ts: now - 90000,
    },
    mobile: {
      active: false,
      token: "",
      ip: "192.168.0.102",
      ips: ["192.168.0.102"],
      port: 45822,
      url: "",
      qr_svg: "",
      connected: false,
      client_label: null,
      last_seen_ts: 0,
    },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: function () {} };
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main", windowLabel: "main" },
    },
    convertFileSrc: function (p) { return p; },
    transformCallback: function (cb) { const id = cbSeq++; cbs[id] = cb; return id; },
    unregisterCallback: function (id) { delete cbs[id]; },
    invoke: async function (cmd, args) {
      if (cmd === "lan_state") return lanState;
      if (cmd === "lan_mobile_status") return lanState.mobile;
      if (cmd === "lan_mobile_start" || cmd === "lan_mobile_refresh") {
        const tok = "demo8k3p9v2x";
        lanState.mobile = {
          active: true,
          token: tok,
          ip: "192.168.0.102",
          ips: ["192.168.0.102"],
          port: 45822,
          url: "http://192.168.0.102:45822/m?t=" + tok,
          qr_svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21"><rect width="21" height="21" fill="#fff"/><rect x="1" y="1" width="6" height="6" fill="#111"/><rect x="2" y="2" width="4" height="4" fill="#fff"/><rect x="3" y="3" width="2" height="2" fill="#111"/><rect x="14" y="1" width="6" height="6" fill="#111"/><rect x="15" y="2" width="4" height="4" fill="#fff"/><rect x="16" y="3" width="2" height="2" fill="#111"/><rect x="1" y="14" width="6" height="6" fill="#111"/><rect x="2" y="15" width="4" height="4" fill="#fff"/><rect x="3" y="16" width="2" height="2" fill="#111"/><rect x="9" y="9" width="3" height="3" fill="#111"/><rect x="13" y="13" width="3" height="3" fill="#111"/><rect x="9" y="15" width="2" height="4" fill="#111"/></svg>',
          connected: false,
          client_label: null,
          last_seen_ts: 0,
        };
        return lanState.mobile;
      }
      if (cmd === "lan_mobile_stop") {
        lanState.mobile = { ...lanState.mobile, active: false, token: "", url: "", qr_svg: "", connected: false };
        return lanState.mobile;
      }
      if (cmd === "lan_update_config" && args && args.config) {
        lanState.config = { ...lanState.config, ...args.config };
        return { ...lanState };
      }
      if (cmd === "lan_reconnect_all") return 1;
      if (cmd === "lan_reconnect_peer") return true;
      if (cmd === "lan_send_clipboard") return [];
      if (cmd === "prepare_for_update") return null;
      if (cmd === "plugin:clipboard-manager|read_text") {
        return location.search.includes("clip=1") ? "https://www.bilibili.com/video/BV1xx411c7mD" : "";
      }
      if (cmd === "plugin:window|set_size") return null;
      if (cmd === "plugin:window|theme") return location.search.includes("theme=dark") ? "dark" : "light";
      if (cmd === "get_statuses" || cmd === "list_modules") return [];
      if (cmd === "ledger_list") {
        return {
          idents: [
            { id: 101, kind: "email", platform: "", value: "fo9c@icloud.com", password: "••••", note: "主力邮箱", color: 1, parent_id: null, files: [], created_ts: now - 864000000 },
            { id: 102, kind: "email", platform: "", value: "fo9c.work@gmail.com", password: "••••", note: "海外/开发", color: 2, parent_id: null, files: [], created_ts: now - 764000000 },
            { id: 103, kind: "phone", platform: "", value: "13800138000", password: "", note: "联通主卡", color: 3, parent_id: null, files: [], created_ts: now - 964000000 },
            { id: 104, kind: "social", platform: "微信", value: "fo9c_wx", password: "", note: "个人微信", color: 4, parent_id: null, files: [], created_ts: now - 664000000 },
            { id: 105, kind: "social", platform: "QQ", value: "100861234", password: "", note: "大号", color: 1, parent_id: null, files: [], created_ts: now - 564000000 },
          ],
          accounts: [
            { id: 1, group: "开发平台", name: "GitHub", url: "https://github.com", username: "fo9c", password: "demo-password", note: "开启 2FA + SSH Key", todo: "月底前轮换 PAT Token", todo_color: 4, recovery: "ABCD-1234", files: [], logo: null, links: [102, 103], backups: [101], created_ts: now - 800000000 },
            { id: 2, group: "开发平台", name: "Cloudflare", url: "https://dash.cloudflare.com", username: "fo9c.work@gmail.com", password: "demo-password", note: "域名托管与 Workers", todo: "", todo_color: 1, recovery: "", files: [], logo: null, links: [102], backups: [], created_ts: now - 700000000 },
            { id: 3, group: "日常服务", name: "Apple ID", url: "https://appleid.apple.com", username: "fo9c@icloud.com", password: "demo-password", note: "国区主力账号", todo: "", todo_color: 1, recovery: "", files: [], logo: null, links: [101, 103], backups: [], created_ts: now - 600000000 },
            { id: 4, group: "日常服务", name: "OpenAI", url: "https://platform.openai.com", username: "fo9c.work@gmail.com", password: "demo-password", note: "ChatGPT Plus + API", todo: "检查账单上限", todo_color: 3, recovery: "", files: [], logo: null, links: [102], backups: [], created_ts: now - 500000000 },
            { id: 5, group: "影音娱乐", name: "哔哩哔哩", url: "https://www.bilibili.com", username: "13800138000", password: "demo-password", note: "年度大会员", todo: "", todo_color: 1, recovery: "", files: [], logo: null, links: [103, 104, 105], backups: [], created_ts: now - 400000000 },
            { id: 6, group: "影音娱乐", name: "Steam", url: "https://store.steampowered.com", username: "fo9c_play", password: "demo-password", note: "已绑手机令牌", todo: "", todo_color: 1, recovery: "R12345", files: [], logo: null, links: [101, 103], backups: [], created_ts: now - 300000000 },
          ],
        };
      }
      if (cmd === "subs_list") {
        const dStr = (offsetDays) => {
          const d = new Date(now + offsetDays * 86400000);
          return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
        };
        return {
          groups: [
            { id: 1, name: "AI 工具", color: 1, sort: 0 },
            { id: 2, name: "云与影音", color: 3, sort: 1 },
            { id: 3, name: "效率软件", color: 2, sort: 2 },
          ],
          subs: [
            { id: 1, group_id: 1, name: "ChatGPT Plus", domain: "chatgpt.com", logo: null, amount: 20, currency: "USD", cycle: 1, start_date: dStr(-120), due_date: dStr(2), created_ts: now - 864000000 },
            { id: 2, group_id: 1, name: "Claude Pro", domain: "claude.ai", logo: null, amount: 20, currency: "USD", cycle: 1, start_date: dStr(-90), due_date: dStr(11), created_ts: now - 764000000 },
            { id: 3, group_id: 2, name: "iCloud+ 200GB", domain: "icloud.com", logo: null, amount: 21, currency: "CNY", cycle: 1, start_date: dStr(-365), due_date: dStr(6), created_ts: now - 664000000 },
            { id: 4, group_id: 2, name: "Netflix", domain: "netflix.com", logo: null, amount: 15.49, currency: "USD", cycle: 1, start_date: dStr(-180), due_date: dStr(19), created_ts: now - 564000000 },
            { id: 5, group_id: 2, name: "哔哩哔哩大会员", domain: "bilibili.com", logo: null, amount: 148, currency: "CNY", cycle: 12, start_date: dStr(-200), due_date: dStr(165), created_ts: now - 464000000 },
            { id: 6, group_id: 3, name: "Raycast Pro", domain: "raycast.com", logo: null, amount: 8, currency: "USD", cycle: 1, start_date: dStr(-60), due_date: dStr(24), created_ts: now - 364000000 },
          ],
          last_paid: { "3": now - 86400000 * 24 },
        };
      }
      if (cmd === "subs_rates") return { ts: now, rates: { CNY: 1, USD: 0.1379, EUR: 0.128, GBP: 0.108, JPY: 21.3, HKD: 1.07 } };
      if (cmd === "fx_prefs_get") return { from: "CNY", to: "JPY", amount: 1000, range: "1m" };
      if (cmd === "fx_cache_get") return { table_ts: now, table_date: "2026-12-26", rates: { USD: 1, CNY: 7.25, JPY: 156.4, HKD: 7.78, EUR: 0.92, GBP: 0.79, KRW: 1430, SGD: 1.35, TWD: 32.6, AUD: 1.59, CAD: 1.43, THB: 34.2 }, history: {} };
      if (cmd === "fx_table_refresh") return { ts: now, date: "2026-12-26", rates: { USD: 1, CNY: 7.25, JPY: 156.4, HKD: 7.78, EUR: 0.92, GBP: 0.79, KRW: 1430, SGD: 1.35, TWD: 32.6, AUD: 1.59, CAD: 1.43, THB: 34.2 } };
      if (cmd === "fx_rate") return { rate: 21.57, date: "2026-12-26" };
      if (cmd === "fx_history") {
        const pts = [];
        for (let i = 29; i >= 0; i--) {
          const d = new Date(now - i * 86400000);
          const s = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
          pts.push([s, +(7.21 + Math.sin(i * 0.35) * 0.035 + (29 - i) * 0.0012).toFixed(4)]);
        }
        return pts;
      }
      if (cmd === "collector_history") return [{ id: "1892341", url: "https://x.com/openai/status/1892341", author: "@OpenAI", text: "Introducing the next generation reasoning model…", ts: now - 3600000 }];
      if (cmd === "bili_history") return [{ bvid: "BV1xx411c7mD", url: "https://www.bilibili.com/video/BV1xx411c7mD", title: "【4K】Mac 与 Windows 跨端效率工具实战演示", ts: now - 7200000 }];
      if (cmd === "douyin_history" || cmd === "youtube_history") return [];
      if (cmd === "netwatch_overview") {
        const mkSeries = (base) => Array.from({ length: 24 }, (_, i) => ({ ts: now - (23 - i) * 150000, value: Math.round(base + Math.sin(i * 0.6) * (base * 0.12)) }));
        return {
          enabled: true,
          clash: { running: true, mode: "rule", tun: true },
          burst: false,
          env: { id: 1, name: "家庭宽带 Wi-Fi", kind: "wifi", since_ts: now - 14400000 },
          local: { ip: "112.96.42.18", isp: "中国联通", region: "广东 深圳" },
          entries: [{ ip: "183.240.12.8", port: 443, org: "CN2 GIA", region: "香港", latency_ms: 28 }],
          exit: { ip: "45.76.192.11", org: "Vultr Tokyo", region: "日本 东京" },
          last_round_ts: now - 12000,
          sites: [
            { id: "google", name: "Google", domestic: false, last: { ts: now - 12000, ok: true, total: 142, tunnel: 31, tls: 48, ttfb: 63, entry: "HK", err: null }, median_1h: 138, min_1h: 118, max_1h: 185, fails_1h: 0, series_1h: mkSeries(140) },
            { id: "github", name: "GitHub", domestic: false, last: { ts: now - 12000, ok: true, total: 196, tunnel: 35, tls: 62, ttfb: 99, entry: "HK", err: null }, median_1h: 189, min_1h: 162, max_1h: 245, fails_1h: 0, series_1h: mkSeries(192) },
            { id: "chatgpt", name: "ChatGPT", domestic: false, last: { ts: now - 12000, ok: true, total: 318, tunnel: 34, tls: 88, ttfb: 196, entry: "HK", err: null }, median_1h: 285, min_1h: 220, max_1h: 360, fails_1h: 1, series_1h: mkSeries(290) },
            { id: "youtube", name: "YouTube", domestic: false, last: { ts: now - 12000, ok: true, total: 560, tunnel: 42, tls: 120, ttfb: 398, entry: "HK", err: null }, median_1h: 510, min_1h: 390, max_1h: 640, fails_1h: 0, series_1h: mkSeries(520) },
            { id: "bilibili", name: "哔哩哔哩", domestic: true, last: { ts: now - 12000, ok: true, total: 36, tunnel: null, tls: 14, ttfb: 22, entry: null, err: null }, median_1h: 34, min_1h: 28, max_1h: 52, fails_1h: 0, series_1h: mkSeries(35) },
            { id: "weixin", name: "微信", domestic: true, last: { ts: now - 12000, ok: true, total: 29, tunnel: null, tls: 11, ttfb: 18, entry: null, err: null }, median_1h: 28, min_1h: 22, max_1h: 41, fails_1h: 0, series_1h: mkSeries(29) },
          ],
        };
      }
      if (cmd === "netwatch_timeline") {
        const n = 48;
        return {
          start: now - 86400000,
          end: now,
          step: 1800000,
          lines: {
            entry: Array.from({ length: n }, (_, i) => Math.round(28 + Math.sin(i * 0.4) * 6)),
            overseas: Array.from({ length: n }, (_, i) => Math.round(175 + Math.cos(i * 0.3) * 32)),
            domestic: Array.from({ length: n }, (_, i) => Math.round(32 + Math.sin(i * 0.5) * 5)),
          },
          state: {
            entry: Array.from({ length: n }, () => 1),
            overseas: Array.from({ length: n }, (_, i) => (i === 22 ? 2 : 1)),
            domestic: Array.from({ length: n }, () => 1),
          },
          envs: [{ start: now - 86400000, end: now, env_id: 1, name: "家庭宽带 Wi-Fi", kind: "wifi" }],
          summary: { entry: { fail_rate: 0, avg: 28 }, overseas: { fail_rate: 0.02, avg: 176 }, domestic: { fail_rate: 0, avg: 32 } },
        };
      }
      if (cmd === "storage_usage") return { root: "/Users/fo9c/Library/Application Support/dev.fo9c.gongjutai", total: 12000000, db: 1800000, logs: 650000, config: 220000, tmp: 150000, cache: 9180000 };
      if (cmd === "ai_engine_status") return { native_apple: false, runtime_ready: true, matte_ready: true, ocr_ready: true, models_dir: "C:\\Users\\fo9c\\AppData\\Roaming\\dev.fo9c.gongjutai\\models", total_bytes: 82400000 };
      if (cmd === "plugin:autostart|is_enabled") return false;
      if (cmd === "plugin:autostart|enable" || cmd === "plugin:autostart|disable") return null;
      if (cmd === "ask_config_get") return { base_url: "https://api.deepseek.com/v1", model: "deepseek-v3.2", extra: "", mcp_servers: [], has_key: true, key_hint: "sk-••9f2a", web_search: true, context_window: 128000, context_window_auto: true };
      if (cmd === "bili_status") return { state: "none", profile: null, saved_at: null };
      if (cmd === "yt_status") return { state: "none", browser: null, saved_at: null, browsers: [{ id: "chrome", name: "Chrome" }, { id: "edge", name: "Edge" }], version: "2026.12.10", bytes: 31400000 };
      if (cmd === "license_signing_status") return { available: false, reason: "未配置私钥" };
      if (cmd === "plugin:app|version") return "0.39.2";
      if (cmd === "plugin:updater|check") {
        if (location.search.includes("update=ready") || location.search.includes("update=downloading")) {
          return {
            rid: 9001,
            currentVersion: "0.39.2",
            version: "0.40.0",
            body: "后台自动静默下载更新，左下角一键重启生效",
            rawJson: {},
          };
        }
        return null;
      }
      if (cmd === "plugin:updater|download") {
        const ch = args && args.onEvent;
        const cbId = typeof ch === "string" && ch.startsWith("__CHANNEL__:") ? Number(ch.slice(12)) : null;
        const send = (ev) => { if (cbId != null && cbs[cbId]) cbs[cbId](ev); };
        send({ event: "Started", data: { contentLength: 1000 } });
        send({ event: "Progress", data: { chunkLength: 680 } });
        if (location.search.includes("update=downloading")) {
          return new Promise(() => {});
        }
        send({ event: "Progress", data: { chunkLength: 320 } });
        send({ event: "Finished" });
        return 9002;
      }
      if (cmd === "plugin:updater|install" || cmd === "plugin:resources|close" || cmd === "plugin:process|restart") return null;
      if (cmd === "plugin:event|listen") return 0;
      if (cmd === "plugin:event|unlisten") return null;
      return null;
    },
  };
})();
</script>`;
  return {
    name: "dev-preview-mock",
    apply: "serve",
    transformIndexHtml(html) {
      return html.replace("</head>", `${script}\n  </head>`);
    },
  };
}

export default defineConfig({
  plugins: [react(), devPreviewMock()],
  // pi-ai 只用到 openai SDK 的一个调用，换成几十行的替身，省约 390KB（见 openai-shim.ts）
  resolve: {
    alias: [{ find: /^openai$/, replacement: fileURLToPath(new URL("./src/modules/quick-ask/openai-shim.ts", import.meta.url)) }],
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  build: {
    target: "safari15",
    minify: "esbuild",
    sourcemap: false,
  },
});
