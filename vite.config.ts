import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react()],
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
