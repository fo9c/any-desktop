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
      if (cmd === "lan_update_config" && args && args.config) {
        lanState.config = { ...lanState.config, ...args.config };
        return { ...lanState };
      }
      if (cmd === "lan_reconnect_all") return 1;
      if (cmd === "lan_reconnect_peer") return true;
      if (cmd === "get_statuses" || cmd === "list_modules") return [];
      if (cmd === "ledger_list") return { accounts: [], idents: [], files: {} };
      if (cmd === "subs_list") return { groups: [], subs: [], last_paid: {} };
      if (cmd === "subs_rates") return { rates: {} };
      if (cmd === "storage_usage") return { root: "/Users/fo9c/Library/Application Support/dev.fo9c.gongjutai", total: 12000000, db: 1800000, logs: 650000, config: 220000, tmp: 150000, cache: 9180000 };
      if (cmd === "ai_engine_status") return { native_apple: false, runtime_ready: true, matte_ready: true, ocr_ready: true, models_dir: "C:\\Users\\fo9c\\AppData\\Roaming\\dev.fo9c.gongjutai\\models", total_bytes: 82400000 };
      if (cmd === "plugin:autostart|is_enabled") return false;
      if (cmd === "plugin:autostart|enable" || cmd === "plugin:autostart|disable") return null;
      if (cmd === "ask_config_get") return { base_url: "", model: "", extra: "", mcp_servers: [], has_key: false, web_search: false, context_window: 0, context_window_auto: true };
      if (cmd === "bili_status") return { state: "none", profile: null, saved_at: null };
      if (cmd === "yt_status") return { state: "none", browser: null, saved_at: null, browsers: [{ id: "chrome", name: "Chrome" }, { id: "edge", name: "Edge" }], version: "2026.12.10", bytes: 31400000 };
      if (cmd === "license_signing_status") return { available: false, reason: "未配置私钥" };
      if (cmd === "plugin:app|version") return "0.38.0";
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
