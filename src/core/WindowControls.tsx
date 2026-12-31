import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Copy, Minus, Square, X } from "lucide-react";
import { isWindows } from "../lib/platform";

/**
 * Windows 无边框窗口右上角极简控制按钮（最小化 / 最大化 / 隐藏到托盘）。
 * 外窗圆角、细描边与阴影统一由 Windows 11 原生 DWM（DWMWCP_ROUND）绘制，避免与前端圆角重叠错位。
 * macOS 使用原生 Overlay 红绿灯，此组件返回 null。
 */
export default function WindowControls() {
  const winMode = isWindows();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!winMode) return;
    let alive = true;
    let unlisten: (() => void) | undefined;
    const w = getCurrentWindow();

    const sync = () => {
      w.isMaximized()
        .then((m) => {
          if (!alive) return;
          setMaximized(m);
          document.documentElement.classList.toggle("is-maximized", m);
        })
        .catch(() => {});
    };

    sync();
    w.onResized(sync)
      .then((off) => {
        if (alive) unlisten = off;
        else off();
      })
      .catch(() => {});

    return () => {
      alive = false;
      unlisten?.();
      document.documentElement.classList.remove("is-maximized");
    };
  }, [winMode]);

  if (!winMode) return null;

  const win = getCurrentWindow();

  return (
    /* 右上角极简窗口控制条，嵌在 52px 顶栏拖动区内 */
    <div className="win-controls" role="group" aria-label="窗口控制">
      <button
        type="button"
        title="最小化"
        aria-label="最小化"
        onClick={() => void win.minimize().catch(() => {})}
        className="win-ctrl-btn"
      >
        <Minus size={13} strokeWidth={1.75} />
      </button>
      <button
        type="button"
        title={maximized ? "还原" : "最大化"}
        aria-label={maximized ? "还原" : "最大化"}
        onClick={() => void win.toggleMaximize().catch(() => {})}
        className="win-ctrl-btn"
      >
        {maximized ? <Copy size={11} strokeWidth={1.75} /> : <Square size={11} strokeWidth={1.75} />}
      </button>
      <button
        type="button"
        title="关闭（隐藏到托盘）"
        aria-label="关闭"
        onClick={() => void win.close().catch(() => {})}
        className="win-ctrl-btn win-ctrl-close"
      >
        <X size={13} strokeWidth={1.75} />
      </button>
    </div>
  );
}
