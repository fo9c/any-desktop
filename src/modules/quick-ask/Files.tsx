// 模型生成的文件卡片：回答正文下方，打开 / 在访达中显示。
import { invoke } from "@tauri-apps/api/core";
import { motion } from "motion/react";
import { ExternalLink, FolderOpen } from "lucide-react";
import { motionTokens } from "../../lib/motion";
import { iconBtn } from "./parts";
import type { FileInfo } from "./types";

export function fmtSize(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

const tint = (v: string) => ({ background: `color-mix(in srgb, var(${v}) 16%, transparent)`, color: `color-mix(in srgb, var(${v}) 75%, var(--text))` });
const GRAY = { background: "var(--fill-selected)", color: "var(--text-2)" };
const PURPLE = { background: "color-mix(in srgb, #a78bfa 18%, transparent)", color: "color-mix(in srgb, #a78bfa 80%, var(--text))" };

function badgeStyle(ext: string) {
  if (["csv", "tsv"].includes(ext)) return tint("--ok");
  if (["json", "yaml", "yml", "toml", "xml"].includes(ext)) return tint("--warn");
  if (["html", "htm", "css", "js", "ts", "tsx", "jsx"].includes(ext)) return tint("--accent");
  if (["md", "txt", "log", "ini"].includes(ext)) return GRAY;
  return PURPLE;
}

export function FileCards({ files }: { files: FileInfo[] }) {
  if (!files.length) return null;
  return (
    <div className="mt-4 flex flex-col gap-2">
      {files.map((f) => (
        <motion.div key={f.path} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={motionTokens.mid} className="flex h-[56px] w-[280px] items-center gap-[10px] rounded-[12px] bg-bg-sub pl-3 pr-2">
          <span className="flex h-[32px] w-[32px] shrink-0 items-center justify-center overflow-hidden rounded-[8px] font-bold uppercase leading-none" style={{ ...badgeStyle(f.ext), fontSize: f.ext.length > 4 ? 9 : 11 }}>
            {f.ext}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] leading-[20px] text-text" title={f.name}>
              {f.name}
            </span>
            <span className="block text-[13px] leading-[18px] tabular-nums text-text-3">{fmtSize(f.bytes)}</span>
          </span>
          <span className="flex shrink-0 items-center gap-[2px] text-text-2">
            <button type="button" title="打开" aria-label="打开" onClick={() => invoke("ask_open_file", { path: f.path }).catch(() => {})} className={iconBtn}>
              <ExternalLink size={14} />
            </button>
            <button type="button" title="在访达中显示" aria-label="在访达中显示" onClick={() => invoke("ask_reveal", { path: f.path }).catch(() => {})} className={iconBtn}>
              <FolderOpen size={14} />
            </button>
          </span>
        </motion.div>
      ))}
    </div>
  );
}
