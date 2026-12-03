/** 文件树的信息展示：悬停提示（类型/大小/修改时间）与右键「属性」弹窗 */

import { invoke } from "@tauri-apps/api/core";
import { ask, message } from "../ui/dialogs";
import type { TreeEntry } from "../core/tree-types";
import { formatBytes } from "../core/format";

interface PathDetails {
  path: string;
  name: string;
  isDir: boolean;
  size: number;
  modified: number;
  created: number;
  readonly: boolean;
}

/** 常见扩展名的中文类型名；未收录的按「XXX 文件」展示 */
const TYPE_NAMES: Record<string, string> = {
  md: "Markdown 文档",
  markdown: "Markdown 文档",
  txt: "文本文档",
  text: "文本文档",
  log: "日志文件",
  json: "JSON 文件",
  yaml: "YAML 文件",
  yml: "YAML 文件",
  toml: "TOML 文件",
  xml: "XML 文件",
  csv: "CSV 表格",
  tsv: "TSV 表格",
  ini: "配置文件",
  ts: "TypeScript 文件",
  tsx: "TypeScript React 文件",
  js: "JavaScript 文件",
  jsx: "JavaScript React 文件",
  rs: "Rust 源文件",
  py: "Python 源文件",
  java: "Java 源文件",
  go: "Go 源文件",
  c: "C 源文件",
  cpp: "C++ 源文件",
  h: "C 头文件",
  css: "样式表",
  html: "HTML 文档",
  sh: "Shell 脚本",
  bat: "批处理文件",
  svg: "SVG 图形",
  pdf: "PDF 文档",
  docx: "Word 文档",
  png: "PNG 图片",
  jpg: "JPEG 图片",
  jpeg: "JPEG 图片",
  gif: "GIF 图片",
  webp: "WebP 图片",
  bmp: "BMP 图片",
  ico: "图标",
  mp3: "MP3 音频",
  m4a: "M4A 音频",
  wav: "WAV 音频",
  aac: "AAC 音频",
  flac: "FLAC 音频",
  mp4: "MP4 视频",
  webm: "WebM 视频",
  xmind: "思维导图",
};

function typeLabel(name: string, isDir: boolean): string {
  if (isDir) return "文件夹";
  const dot = name.lastIndexOf(".");
  // dot <= 0 覆盖没有扩展名和以点开头的隐藏文件
  if (dot <= 0) return "文件";
  const ext = name.slice(dot + 1).toLowerCase();
  return TYPE_NAMES[ext] ?? `${ext.toUpperCase()} 文件`;
}

function formatTime(ms: number): string {
  if (ms <= 0) return "—";
  return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

let tipElement: HTMLDivElement | null = null;
let tipTimer: number | null = null;

function ensureTip(): HTMLDivElement {
  if (!tipElement) {
    tipElement = document.createElement("div");
    tipElement.className = "tree-tooltip";
    tipElement.hidden = true;
    document.body.appendChild(tipElement);
    // 树滚动后位置就失效了，捕获阶段能覆盖内部容器的滚动
    document.addEventListener("scroll", hideHoverInfo, true);
  }
  return tipElement;
}

/** 隐藏悬停提示；树重新渲染时也要调用，否则行被替换后 mouseleave 不会触发 */
export function hideHoverInfo(): void {
  if (tipTimer !== null) {
    window.clearTimeout(tipTimer);
    tipTimer = null;
  }
  if (tipElement) tipElement.hidden = true;
}

function tipRow(label: string, value: string): HTMLElement {
  const row = document.createElement("div");
  row.className = "tt-row";
  const key = document.createElement("span");
  key.textContent = label;
  const val = document.createElement("span");
  val.textContent = value;
  row.append(key, val);
  return row;
}

function fillTip(tip: HTMLElement, entry: TreeEntry): void {
  const name = document.createElement("div");
  name.className = "tt-name";
  name.textContent = entry.name;

  const rows = [tipRow("类型", typeLabel(entry.name, entry.isDir))];
  if (!entry.isDir) rows.push(tipRow("大小", formatBytes(entry.size)));
  rows.push(tipRow("修改时间", formatTime(entry.modified)));
  tip.replaceChildren(name, ...rows);
}

/** 给树行挂上悬停提示；延迟 400ms 再弹，避免鼠标扫过时闪烁 */
export function attachHoverInfo(row: HTMLElement, entry: TreeEntry): void {
  row.addEventListener("mouseenter", () => {
    hideHoverInfo();
    tipTimer = window.setTimeout(() => {
      tipTimer = null;
      const tip = ensureTip();
      fillTip(tip, entry);
      tip.hidden = false;

      const rowRect = row.getBoundingClientRect();
      const rect = tip.getBoundingClientRect();
      // 优先放在行的右侧，空间不足时翻到左侧
      let left = rowRect.right + 8;
      if (left + rect.width > window.innerWidth - 8) {
        left = Math.max(8, rowRect.left - rect.width - 8);
      }
      let top = rowRect.top;
      if (top + rect.height > window.innerHeight - 8) {
        top = Math.max(8, window.innerHeight - rect.height - 8);
      }
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    }, 400);
  });
  row.addEventListener("mouseleave", hideHoverInfo);
  row.addEventListener("contextmenu", hideHoverInfo);
}

function parentOf(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut > 0 ? path.slice(0, cut) : path;
}

function buildPropertyTable(details: PathDetails): HTMLElement {
  const table = document.createElement("div");
  table.style.cssText =
    "display:grid;grid-template-columns:auto 1fr;gap:4px 14px;text-align:left;min-width:340px;max-width:540px;";

  const rows: Array<[string, string]> = [
    ["名称", details.name],
    ["位置", parentOf(details.path)],
    ["类型", typeLabel(details.name, details.isDir)],
  ];
  if (!details.isDir) {
    rows.push(["大小", `${formatBytes(details.size)}（${details.size.toLocaleString("zh-CN")} 字节）`]);
  }
  rows.push(["修改时间", formatTime(details.modified)]);
  if (details.created > 0) rows.push(["创建时间", formatTime(details.created)]);
  rows.push(["只读", details.readonly ? "是" : "否"]);

  for (const [label, value] of rows) {
    const key = document.createElement("span");
    key.textContent = label;
    key.style.cssText = "color:var(--text-dim);white-space:nowrap;";
    const val = document.createElement("span");
    val.textContent = value;
    val.style.cssText = "word-break:break-all;";
    table.append(key, val);
  }
  return table;
}

/** 右键「属性」：从后端读取最新元数据，文件被删除时给出提示；只需要路径即可 */
export async function showProperties(entry: Pick<TreeEntry, "path">): Promise<void> {
  let details: PathDetails;
  try {
    details = await invoke<PathDetails>("path_details", { path: entry.path });
  } catch (error) {
    await message(`无法读取文件信息：\n${error}`);
    return;
  }
  await ask(buildPropertyTable(details), [{ label: "关闭", value: "ok", primary: true }]);
}
