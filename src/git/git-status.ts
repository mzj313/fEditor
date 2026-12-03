//! 文件树 Git 状态着色：一次 git status 拿到整仓库改动，
//! 文件按自身状态码上色，目录聚合子项颜色（与 IDEA 的改动目录着色一致）。
//! 提交弹窗里的状态码配色也从这里取，保证两处一致。

import { invoke } from "@tauri-apps/api/core";
import { normalizePath } from "../core/format";

interface GitStatusEntry {
  path: string;
  xy: string;
}

interface GitStatusReport {
  root: string;
  entries: GitStatusEntry[];
}

/** 状态码配色：新增绿、修改橙、删除红、重命名/复制紫、未跟踪蓝 */
const STATUS_COLORS: Record<string, string> = {
  A: "#3fb950",
  M: "#d29922",
  D: "#f85149",
  R: "#a371f7",
  C: "#a371f7",
  "?": "#58a6ff",
};
const FALLBACK_COLOR = "#8b949e";

/** 目录聚合的优先级：有实际修改时优先展示修改，未跟踪放最后 */
const CODE_PRIORITY = ["M", "A", "D", "R", "C", "?"];

/** porcelain 两位码取第一个非空格位：暂存与工作区都有改动时优先看暂存 */
export function statusColor(xy: string): string {
  if (xy === "??") return STATUS_COLORS["?"];
  const code = xy.replace(/ /g, "").charAt(0);
  return STATUS_COLORS[code] ?? FALLBACK_COLOR;
}

/** 归一化成单个状态字符，聚合目录时用它比较优先级 */
function codeOf(xy: string): string {
  if (xy === "??") return "?";
  const code = xy.replace(/ /g, "").charAt(0);
  return CODE_PRIORITY.includes(code) ? code : "M";
}

function dirOf(path: string): string {
  const cut = path.lastIndexOf("/");
  if (cut < 0) return "";
  const parent = path.slice(0, cut);
  // 盘符根补回斜杠，否则 d: 与 d:/ 会被当成两个不同目录
  return /^[a-z]:$/.test(parent) ? `${parent}/` : parent;
}

/** 归一化路径 → 状态码；文件与目录分开存，查询时按树节点类型取 */
let files = new Map<string, string>();
let dirs = new Map<string, string>();
/** 归一化的仓库根，目录聚合只走到这里为止 */
let repoRoot = "";
/** 当前工作区根：刷新沿用，避免每个调用点都传 */
let treeRoot = "";

let running = false;
let rerun = false;

/** 状态刷新完成，文件树据此重新上色 */
export const GIT_STATUS_CHANGED = "git-status-changed";

/** 文件行颜色：无改动返回空串，调用方据此保持默认样式 */
export function fileStatusColor(path: string): string {
  const xy = files.get(normalizePath(path));
  return xy ? statusColor(xy) : "";
}

/** 目录行颜色：目录内任意文件有改动即着色，取优先级最高的状态 */
export function dirStatusColor(path: string): string {
  const xy = dirs.get(normalizePath(path));
  return xy ? statusColor(xy) : "";
}

/** 工作区根变化（打开文件夹 / 刷新）时整体重读 */
export function loadGitStatus(root: string): void {
  treeRoot = root;
  void run();
}

/** 保存、暂存、撤销后由调用方触发，沿用当前工作区根 */
export function refreshGitStatus(): void {
  if (treeRoot) void run();
}

async function run(): Promise<void> {
  // 连续保存会密集触发：跑到一半的请求合并成结束后的补跑一次
  if (running) {
    rerun = true;
    return;
  }
  running = true;
  const requested = treeRoot;
  try {
    const report = await invoke<GitStatusReport | null>("git_status_map", {
      path: requested,
    }).catch(() => null);
    // 期间工作区根又换了：这次结果作废，补跑会读新根
    if (requested !== treeRoot) return;
    apply(report);
    window.dispatchEvent(new Event(GIT_STATUS_CHANGED));
  } finally {
    running = false;
    if (rerun) {
      rerun = false;
      void run();
    }
  }
}

function apply(report: GitStatusReport | null): void {
  files = new Map();
  dirs = new Map();
  repoRoot = report ? normalizePath(report.root) : "";
  if (!report) return;

  for (const entry of report.entries) {
    files.set(normalizePath(entry.path), entry.xy);
  }

  // 目录颜色逐级向上合并，碰到仓库根就停（仓库外的目录不该被着色）
  for (const [path, xy] of files) {
    const code = codeOf(xy);
    const rank = CODE_PRIORITY.indexOf(code);
    let dir = dirOf(path);
    while (dir.length > repoRoot.length && dir.startsWith(repoRoot)) {
      const prev = dirs.get(dir);
      if (!prev || rank < CODE_PRIORITY.indexOf(prev)) dirs.set(dir, code);
      dir = dirOf(dir);
    }
  }
}
