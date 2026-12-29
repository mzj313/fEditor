import { invoke } from "@tauri-apps/api/core";
import { showContextMenu, type MenuEntry } from "../ui/context-menu";
import { ask, closeModal, message } from "../ui/dialogs";
import { createDiffPreview } from "./diff-tab";
import type { FileTree, TreeEntry } from "../files/file-tree";
import {
  compareWithHead,
  readRevision,
  readWorking,
  restoreFile,
  showFileHistory,
  stageFile,
} from "./git-diff-actions";
import { refreshGitStatus, statusColor } from "./git-status";
import { parentDir } from "../core/paths";
import { addPinned, isPinned, removePinned } from "../app/session-state";
import { showTransientStatus } from "../ui/statusbar";
import { normalizePath } from "../core/format";
import { app } from "../app/app-context";
import { reloadTab } from "../tabs/tab-save";
import { binaryKindOf } from "../core/file-kind";
import type { TerminalPanel } from "../ui/terminal";
import { createEntry, createEntryIn, deleteEntry, renameEntry } from "../files/tree-files";
import { showProperties } from "../files/file-info";

interface GitRepoInfo {
  root: string;
}

let tree: FileTree | null = null;
let terminal: TerminalPanel | null = null;
let openPath: ((path: string) => Promise<void>) | null = null;

/** 依赖在 main.ts 里创建完成后注入，避免模块间循环 import */
export function initGitMenu(deps: {
  tree: FileTree;
  terminal: TerminalPanel;
  openPath: (path: string) => Promise<void>;
}): void {
  tree = deps.tree;
  terminal = deps.terminal;
  openPath = deps.openPath;
}

/** 文件树右键菜单：文件用其父目录，目录用自身，空白处用工作区根 */
export async function showTreeMenu(entry: TreeEntry | null, event: MouseEvent): Promise<void> {
  if (!tree || !terminal) return;
  const root = tree.currentRoot;
  if (!root) return;
  const target = entry ? (entry.isDir ? entry.path : parentDir(entry.path)) : root;

  // 先判断是否在 git 仓库下，再一次性弹出菜单，避免菜单弹出后又被替换而闪烁
  const repo = await invoke<GitRepoInfo | null>("git_repo_info", { path: target }).catch(
    () => null,
  );

  // git log 默认展示整个仓库；按所选对象给出过滤范围：
  // 文件的 cwd 已在父目录，过滤用文件名；目录的 cwd 就是自身，用 "." 覆盖其下全部
  const logScope = entry ? (entry.isDir ? "." : entry.name) : "";

  const entries: MenuEntry[] = [];
  // 开新分组：前一项已经是分隔符时不再重复插入
  const next = (): void => {
    if (entries.length > 0 && entries[entries.length - 1].type !== "separator") {
      entries.push({ type: "separator" });
    }
  };
  // 文件才提供「用新标签打开」；已在标签里打开时切过去，避免同一文件出现两份
  if (entry && !entry.isDir && openPath) {
    entries.push({ type: "item", label: "用新标签打开", action: () => void openPath?.(entry.path) });
  }
  // 新建与刷新只对空白处或目录有意义，文件行走它们只会误导
  const onFolder = !entry || entry.isDir;
  if (onFolder) {
    next();
    entries.push(
      { type: "item", label: "新建文件…", action: () => void createEntry(entry, false) },
      { type: "item", label: "新建文件夹…", action: () => void createEntry(entry, true) },
      pinEntry(target),
    );
  }
  if (entry) {
    next();
    entries.push(
      { type: "item", label: "重命名…", action: () => void renameEntry(entry) },
      { type: "item", label: "删除", action: () => void deleteEntry(entry) },
    );
    // 目录用默认程序打开等同于资源管理器，菜单里已有「打开」项
    if (!entry.isDir) {
      entries.push({
        type: "item",
        label: "用默认程序打开",
        action: () => openWithDefaultApp(entry.path),
      });
    }
    entries.push(
      { type: "item", label: "复制路径", action: () => copyPath(entry) },
      { type: "item", label: revealLabel(entry.isDir), action: () => revealEntry(entry) },
      { type: "item", label: "属性…", action: () => void showProperties(entry) },
    );
  }
  next();
  entries.push({ type: "item", label: "在集成终端打开", action: () => void terminal?.open(target) });
  if (onFolder) {
    entries.push({ type: "item", label: "刷新", action: () => void tree?.refreshDir(target) });
  } else if (entry) {
    // 文件的「刷新」：重读所在目录，并把已打开的该文件标签从磁盘重新加载
    entries.push({ type: "item", label: "刷新", action: () => void refreshFileEntry(entry) });
  }
  // 展开/折叠是低频视图操作，收进子菜单避免把主菜单撑长
  entries.push({
    type: "submenu",
    label: "目录",
    entries: [
      { type: "item", label: "展开全部（3 层）", action: () => void tree?.expandAll() },
      { type: "item", label: "折叠全部", action: () => void tree?.collapseAll() },
    ],
  });
  // Git 子菜单收在最下面：上半部留给打开/新建/重命名等高频文件操作
  // 目录行右键时把范围限定在该目录，文件/空白处仍为整个仓库。
  // 文件树多选时快照选中集合，提交弹窗据此预勾选
  if (repo) {
    next();
    // 文件树多选时快照选中集合，提交弹窗据此预勾选
    const preselect = tree.getSelection();
    entries.push(
      ...gitMenuEntries(
        target,
        logScope,
        entry,
        entry?.isDir ? entry.path : undefined,
        preselect,
      ),
    );
  }

  showContextMenu(event.clientX, event.clientY, entries);
}

/**
 * 只有目录路径的位置（资源管理器顶部面包屑）右键：
 * 与目录行菜单保持一致，但不提供重命名/删除——面包屑可能指向工作区之上的祖先目录。
 */
export async function showFolderMenu(dir: string, event: MouseEvent): Promise<void> {
  if (!tree || !terminal) return;
  const repo = await invoke<GitRepoInfo | null>("git_repo_info", { path: dir }).catch(
    () => null,
  );

  const entries: MenuEntry[] = [];
  const next = (): void => {
    if (entries.length > 0 && entries[entries.length - 1].type !== "separator") {
      entries.push({ type: "separator" });
    }
  };
  next();
  entries.push(
    { type: "item", label: "新建文件…", action: () => void createEntryIn(dir, false) },
    { type: "item", label: "新建文件夹…", action: () => void createEntryIn(dir, true) },
    pinEntry(dir),
  );
  next();
  entries.push(
    { type: "item", label: "复制路径", action: () => copyPathText(dir) },
    { type: "item", label: revealLabel(true), action: () => revealPath(dir) },
    { type: "item", label: "属性…", action: () => void showProperties({ path: dir }) },
  );
  next();
  entries.push({ type: "item", label: "在集成终端打开", action: () => void terminal?.open(dir) });
  // 面包屑任意一级都能刷新该层目录内容
  entries.push({ type: "item", label: "刷新", action: () => void tree?.refreshDir(dir) });
  // Git 子菜单与文件树菜单一致，收在最下面
  if (repo) {
    next();
    entries.push(...gitMenuEntries(dir, ".", null, dir));
  }

  showContextMenu(event.clientX, event.clientY, entries);
}

/**
 * 文件的「刷新」：重读父目录列表，该文件已打开的标签再从磁盘重新加载。
 * 有未保存修改时先确认，避免一次「刷新」悄悄丢掉编辑内容。
 */
async function refreshFileEntry(entry: TreeEntry): Promise<void> {
  const path = normalizePath(entry.path);
  await tree?.refreshDir(parentDir(entry.path));
  let reloaded = 0;
  for (const tab of app.store.tabs) {
    if (!tab.path || normalizePath(tab.path) !== path) continue;
    if (tab.dirty) {
      const choice = await ask(
        `“${tab.title}”有未保存的修改，刷新将从磁盘重新加载并丢弃这些修改。确定继续吗？`,
        [
          { label: "丢弃并重载", value: "reload", primary: true },
          { label: "取消", value: "cancel" },
        ],
      );
      if (choice !== "reload") continue;
    }
    tab.langApplied = false;
    await reloadTab(tab);
    reloaded += 1;
  }
  showTransientStatus(reloaded > 0 ? "已刷新并重新加载" : "已刷新");
}

/** 任意目录的 Git 子菜单项；不在 git 仓库内时返回空数组，调用方据此决定是否追加 */export async function gitEntriesFor(dir: string): Promise<MenuEntry[]> {
  const repo = await invoke<GitRepoInfo | null>("git_repo_info", { path: dir }).catch(
    () => null,
  );
  return repo ? gitMenuEntries(dir, ".", null, dir) : [];
}

/** macOS 用 Finder 的措辞，其余平台用资源管理器 */
const IS_MAC = navigator.userAgent.includes("Mac OS X");

/** 文件是"显示"（选中定位），目录是"打开"（进入目录） */
function revealLabel(isDir: boolean): string {
  if (IS_MAC) return isDir ? "在 Finder 中打开" : "在 Finder 中显示";
  return isDir ? "在文件资源管理器中打开" : "在文件资源管理器中显示";
}

/** 交给系统文件管理器定位；失败时给出提示，避免看起来没反应 */
function revealPath(path: string): void {
  void invoke("reveal_in_file_manager", { path }).catch((error) =>
    void message(`无法打开文件管理器：\n${error}`),
  );
}

function revealEntry(entry: TreeEntry): void {
  revealPath(entry.path);
}

/** 复制完整路径到剪贴板；失败时给出提示，避免看起来没反应 */
function copyPathText(path: string): void {
  void navigator.clipboard.writeText(path).then(
    () => showTransientStatus("已复制路径"),
    () => showTransientStatus("复制路径失败"),
  );
}

function copyPath(entry: TreeEntry): void {
  copyPathText(entry.path);
}

/** 交给系统默认程序打开：HTML 给浏览器、图片给看图工具等 */
function openWithDefaultApp(path: string): void {
  void invoke("open_path_external", { path }).catch((error) =>
    void message(`无法用默认程序打开：\n${error}`),
  );
}

/** 目录的快速访问开关：已在列表里就显示取消固定 */
function pinEntry(path: string): MenuEntry {
  return isPinned(path)
    ? { type: "item", label: "取消快速访问固定", action: () => removePinned(path) }
    : { type: "item", label: "固定到快速访问", action: () => addPinned(path) };
}

function gitMenuEntries(
  dir: string,
  logScope: string,
  entry: TreeEntry | null,
  scopeDir?: string,
  preselect: string[] = [],
): MenuEntry[] {  // 菜单文字统一中文；会落到终端执行的项在括号里保留命令名，便于对照
  const entries: MenuEntry[] = [];
  // 文本文件才提供差异对比与写操作；PDF/图片等二进制文件直接对比没有意义
  if (entry && !entry.isDir && binaryKindOf(entry.name) === null) {
    entries.push(
      { type: "item", label: "与 HEAD 对比", action: () => void compareWithHead(entry.path) },
      { type: "item", label: "查看历史…", action: () => void showFileHistory(entry.path) },
      { type: "separator" },
      { type: "item", label: "添加到暂存区", action: () => void stageFile(entry.path) },
      { type: "item", label: "撤销修改…", action: () => void restoreFile(entry.path) },
      { type: "separator" },
    );
  }
  entries.push(
    {
      type: "item",
      label: "查看状态（git status）",
      action: () => void terminal?.run(dir, "git status -sb"),
    },
    {
      type: "item",
      label: "终端日志（git log）",
      action: () => void runGitLog(dir, logScope),
    },
    { type: "separator" },
    { type: "item", label: "拉取（git pull）", action: () => void terminal?.run(dir, "git pull") },
    { type: "item", label: "推送（git push）", action: () => void terminal?.run(dir, "git push") },
    {
      type: "item",
      label:
        preselect.length > 1
          ? `提交改动…（git commit，已预选 ${preselect.length} 项）`
          : "提交改动…（git commit）",
      action: () => void commitAllChanges(dir, scopeDir, preselect),
    },
    { type: "separator" },
    {
      type: "item",
      label: "重置到远端…（git reset --hard）",
      action: () => void discardLocalToUpstream(dir),
    },
  );
  return [{ type: "submenu", label: "Git", entries }];
}

/** 丢弃本地改动并对齐远端：确认后 fetch + reset --hard，再刷新文件树和已打开标签 */
async function discardLocalToUpstream(dir: string): Promise<void> {
  const choice = await ask(
    "将执行：\n  git fetch --prune\n  git reset --hard <上游分支>\n\n" +
      "工作区和暂存区的未提交修改、本地未推送的提交都会被丢弃；未跟踪的新文件会保留。\n" +
      "仍在磁盘上的已打开文件会重新加载，未保存的编辑内容也会丢失。\n\n" +
      "此操作无法撤销，确定继续吗？",
    [
      { label: "丢弃并重置", value: "reset", primary: true },
      { label: "取消", value: "cancel" },
    ],
  );
  if (choice !== "reset") return;

  let report: { root: string; upstream: string };
  try {
    report = await invoke<{ root: string; upstream: string }>("git_discard_to_upstream", {
      path: dir,
    });
  } catch (error) {
    await message(`重置到远端失败：\n${error}`);
    return;
  }

  void tree?.refresh();
  // 重置改变了磁盘内容：把仓库内仍存在的已打开标签按新内容重载
  const root = normalizePath(report.root);
  for (const tab of app.store.tabs) {
    if (!tab.path || tab.diff) continue;
    const path = normalizePath(tab.path);
    if (path !== root && !path.startsWith(root.endsWith("/") ? root : `${root}/`)) continue;
    const exists = await invoke<boolean>("path_exists", { path: tab.path }).catch(() => false);
    if (!exists) continue;
    tab.langApplied = false;
    await reloadTab(tab);
  }
  showTransientStatus(`已重置到 ${report.upstream}`);
}

/** 按所选文件/目录查看提交历史；引号规则要等终端起来后才能确定 */
async function runGitLog(dir: string, scope: string): Promise<void> {
  if (!terminal) return;
  await terminal.open(dir);
  const filter = scope ? ` -- ${terminal.quoteArg(scope)}` : "";
  // --oneline 只有短 hash 和标题，看不到作者；显式指定格式补上作者与日期
  const format = terminal.quoteArg("%h %ad %an  %s");
  // 提交日期精确到秒（本机时区）；格式串含空格，经过终端要重新引起来
  const dateFmt = terminal.quoteArg("format-local:%Y-%m-%d %H:%M:%S");
  await terminal.run(dir, `git log --graph --date=${dateFmt} -20 --pretty=${format}${filter}`);
}

/** 还原文 git 加引号的路径：中文等非 ASCII 会被转成八进制字节转义 */
function unquoteGitPath(quoted: string): string {
  let out = "";
  const bytes: number[] = [];
  // 八进制转义是 UTF-8 字节，需要攒够一段再用 TextDecoder 还原
  const flush = () => {
    if (bytes.length === 0) return;
    out += new TextDecoder().decode(new Uint8Array(bytes));
    bytes.length = 0;
  };

  for (let index = 0; index < quoted.length; index += 1) {
    const char = quoted[index];
    if (char !== "\\") {
      flush();
      out += char;
      continue;
    }
    const next = quoted[index + 1] ?? "";
    if (next >= "0" && next <= "7") {
      bytes.push(parseInt(quoted.slice(index + 1, index + 4), 8));
      index += 3;
      continue;
    }
    flush();
    out += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next;
    index += 1;
  }
  flush();
  return out;
}

/** 从 porcelain 行解析真实路径：去掉状态码，处理引号转义与重命名 */
function parseStatusPaths(line: string): { left: string; right: string } {
  const rest = line.slice(3);
  const clean = (part: string) =>
    part.startsWith('"') && part.endsWith('"') ? unquoteGitPath(part.slice(1, -1)) : part;
  const arrow = rest.indexOf(" -> ");
  if (arrow < 0) {
    const path = clean(rest);
    return { left: path, right: path };
  }
  return { left: clean(rest.slice(0, arrow)), right: clean(rest.slice(arrow + 4)) };
}

/** Windows 盘符不区分大小写；其余平台保持原样 */
function foldPath(path: string): string {
  return /^[A-Za-z]:/.test(path) ? path.toLowerCase() : path;
}

/** target 相对仓库根的子路径；不在仓库内或恰好是仓库根时返回空串 */
function repoRelative(workRoot: string, target: string): string {
  const root = workRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  const path = target.replace(/\\/g, "/").replace(/\/+$/, "");
  const foldedRoot = foldPath(root);
  const foldedPath = foldPath(path);
  if (foldedPath === foldedRoot || !foldedPath.startsWith(`${foldedRoot}/`)) return "";
  return path.slice(root.length + 1);
}

/** rel 是否落在 scope 目录内；scope 为空表示不限范围 */
function inScope(rel: string, scope: string): boolean {
  if (!scope) return true;
  const foldedRel = foldPath(rel);
  const foldedScope = foldPath(scope);
  return foldedRel === foldedScope || foldedRel.startsWith(`${foldedScope}/`);
}

interface ChangePicker {
  element: HTMLElement;
  /** 当前勾选的文件路径；弹窗关闭后仍可读取 */
  selected(): string[];
  /** 输入框里的提交信息（已去首尾空白） */
  message(): string;
  focusMessage(): void;
  /** 提交结束或取消时复原卡片位置/尺寸，避免影响后续弹窗 */
  cleanup(): void;
}

interface PairResult {
  head: string | null;
  working: string | null;
}

interface PickerEntry {
  left: string;
  right: string;
  row: HTMLDivElement;
  box: HTMLInputElement;
}

function hint(text: string): HTMLDivElement {
  const node = document.createElement("div");
  node.className = "diff-empty";
  node.textContent = text;
  return node;
}

/**
 * 把 git status --porcelain 的行渲染成带复选框的清单：
 * 左侧勾选决定是否提交，单击行在右侧预览与 HEAD 的差异（与 IDEA 一致）；
 * 文件按完整目录层级折叠，文件夹复选框级联到子文件。
 * preselect 是文件树多选传来的绝对路径（文件或目录）：命中的条目默认勾选，
 * 其余不勾；一个都没命中时维持全选，避免打开弹窗就是空勾选。
 */
function buildChangePicker(
  changes: string[],
  workRoot: string,
  scopeLabel = "",
  preselect: string[] = [],
): ChangePicker {
  const wrap = document.createElement("div");
  wrap.className = "commit-picker";

  // 标题栏：拖动移动弹窗、双击最大化；右侧最大化/还原与取消
  const titlebar = document.createElement("div");
  titlebar.className = "commit-titlebar";
  const title = document.createElement("span");
  title.className = "commit-title";
  title.textContent = "提交改动";
  const chrome = document.createElement("div");
  chrome.className = "commit-titlebar-actions";
  const maxButton = document.createElement("button");
  maxButton.type = "button";
  maxButton.textContent = "⤢";
  maxButton.title = "最大化（双击标题栏亦可）";
  const closeButton = document.createElement("button");
  closeButton.type = "button";
  closeButton.textContent = "×";
  closeButton.title = "取消提交";
  chrome.append(maxButton, closeButton);
  titlebar.append(title, chrome);
  wrap.append(titlebar);

  // 弹窗卡片按需查找：元素在 ask() 之后才挂进 DOM
  const cardOf = (): HTMLElement | null => wrap.closest(".modal-card") as HTMLElement | null;
  let offset = { x: 0, y: 0 };
  let savedSize: { width: string; height: string } | null = null;

  const applyOffset = (): void => {
    const card = cardOf();
    if (!card || card.classList.contains("commit-max")) return;
    card.style.transform =
      offset.x === 0 && offset.y === 0 ? "" : `translate(${offset.x}px, ${offset.y}px)`;
  };

  const setMaximized = (max: boolean): void => {
    const card = cardOf();
    if (!card || max === card.classList.contains("commit-max")) return;
    if (max) {
      savedSize = { width: card.style.width, height: card.style.height };
      card.classList.add("commit-max");
      // 撑满时忽略拖动偏移，否则整张卡片会被平移到屏幕外
      card.style.transform = "";
    } else {
      card.classList.remove("commit-max");
      if (savedSize) {
        card.style.width = savedSize.width;
        card.style.height = savedSize.height;
        savedSize = null;
      }
      applyOffset();
    }
    maxButton.textContent = max ? "⤡" : "⤢";
    maxButton.title = max ? "还原（双击标题栏亦可）" : "最大化（双击标题栏亦可）";
  };

  const toggleMax = (): void => {
    const card = cardOf();
    if (card) setMaximized(!card.classList.contains("commit-max"));
  };

  maxButton.addEventListener("click", toggleMax);
  closeButton.addEventListener("click", () => closeModal("cancel"));
  titlebar.addEventListener("dblclick", (event) => {
    if ((event.target as HTMLElement).closest("button")) return;
    toggleMax();
  });

  titlebar.addEventListener("pointerdown", (event) => {
    if ((event.target as HTMLElement).closest("button")) return;
    const card = cardOf();
    if (!card || card.classList.contains("commit-max")) return;
    event.preventDefault();
    titlebar.setPointerCapture(event.pointerId);
    // rect 含当前 transform，先还原出未平移时的位置，再做边界约束
    const rect = card.getBoundingClientRect();
    const left0 = rect.left - offset.x;
    const top0 = rect.top - offset.y;
    const startX = event.clientX;
    const startY = event.clientY;
    const baseX = offset.x;
    const baseY = offset.y;
    // 横向至少留 160px 可见，纵向标题栏不能滑出屏幕
    const minX = 160 - rect.width - left0;
    const maxX = window.innerWidth - 160 - left0;
    const minY = -top0;
    const maxY = window.innerHeight - 44 - top0;
    const move = (moveEvent: PointerEvent): void => {
      offset = {
        x: Math.min(Math.max(baseX + moveEvent.clientX - startX, minX), maxX),
        y: Math.min(Math.max(baseY + moveEvent.clientY - startY, minY), maxY),
      };
      applyOffset();
    };
    const stop = (): void => {
      titlebar.removeEventListener("pointermove", move);
      titlebar.removeEventListener("pointerup", stop);
      titlebar.removeEventListener("pointercancel", stop);
    };
    titlebar.addEventListener("pointermove", move);
    titlebar.addEventListener("pointerup", stop);
    titlebar.addEventListener("pointercancel", stop);
  });

  const head = document.createElement("div");
  head.className = "commit-head";
  head.textContent = scopeLabel
    ? `本次改动共 ${changes.length} 个文件（仅 ${scopeLabel}）；勾选要提交的，单击文件可预览改动。`
    : `本次改动共 ${changes.length} 个文件，勾选要提交的；单击文件可预览改动。`;
  wrap.append(head);

  const toolbar = document.createElement("div");
  toolbar.className = "commit-toolbar";
  const allLabel = document.createElement("label");
  allLabel.style.cssText = "display:flex;align-items:center;gap:6px;cursor:pointer;";
  const allBox = document.createElement("input");
  allBox.type = "checkbox";
  allBox.checked = true;
  allLabel.append(allBox, document.createTextNode("全选"));

  const count = document.createElement("span");
  count.style.opacity = "0.7";
  toolbar.append(allLabel, count);
  wrap.append(toolbar);

  const body = document.createElement("div");
  body.className = "commit-body";

  const list = document.createElement("div");
  list.className = "commit-list";

  // 两栏之间可拖动：向左/右调整清单宽度，双击恢复默认
  const splitter = document.createElement("div");
  splitter.className = "commit-splitter";
  splitter.title = "拖动调整两栏宽度（双击恢复）";

  const pane = document.createElement("div");
  pane.className = "commit-preview";
  const paneHead = document.createElement("div");
  paneHead.className = "commit-preview-head";
  const panePath = document.createElement("span");
  panePath.className = "commit-preview-path";
  panePath.textContent = "选择文件查看改动";
  const paneStats = document.createElement("span");
  paneStats.className = "commit-preview-stats";
  paneHead.append(panePath, paneStats);
  const paneBody = document.createElement("div");
  paneBody.className = "commit-preview-body";
  paneBody.append(hint("单击左侧文件，查看与 HEAD 的差异"));
  pane.append(paneHead, paneBody);

  body.append(list, splitter, pane);
  wrap.append(body);

  // 拖动分隔条调整清单宽度；上限给预览留出最小可用宽度
  splitter.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    splitter.setPointerCapture(event.pointerId);
    splitter.classList.add("dragging");
    const bodyRect = body.getBoundingClientRect();
    const move = (moveEvent: PointerEvent): void => {
      const width = Math.min(
        Math.max(moveEvent.clientX - bodyRect.left, 220),
        Math.max(220, bodyRect.width - 240),
      );
      list.style.flex = `0 0 ${Math.round(width)}px`;
    };
    const stop = (): void => {
      splitter.classList.remove("dragging");
      splitter.removeEventListener("pointermove", move);
      splitter.removeEventListener("pointerup", stop);
      splitter.removeEventListener("pointercancel", stop);
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", stop);
    splitter.addEventListener("pointercancel", stop);
  });
  splitter.addEventListener("dblclick", () => {
    list.style.flex = "";
  });

  const entries: PickerEntry[] = [];
  const joinRoot = (rel: string): string =>
    `${workRoot.replace(/\/+$/, "")}/${rel.replace(/^\/+/, "")}`;
  const cache = new Map<string, PairResult | { error: string }>();
  let request = 0;
  let active: PickerEntry | null = null;

  const showPair = (pair: PairResult): void => {
    const view = createDiffPreview(pair.head ?? "", pair.working ?? "");
    paneStats.replaceChildren();
    if (view.changes > 0) {
      const add = document.createElement("span");
      add.className = "diff-stat-add";
      add.textContent = `+${view.added}`;
      const del = document.createElement("span");
      del.className = "diff-stat-del";
      del.textContent = `−${view.deleted}`;
      const total = document.createElement("span");
      total.className = "diff-stat-count";
      total.textContent = `${view.changes} 处改动`;
      paneStats.append(add, del, total);
    }
    if (active) {
      const suffix =
        pair.head === null ? "（新文件）" : pair.working === null ? "（已删除）" : "";
      panePath.textContent = active.right + suffix;
      panePath.title = active.right;
    }
    paneBody.replaceChildren(view.element);
  };

  const select = async (entry: PickerEntry): Promise<void> => {
    active?.row.classList.remove("active");
    active = entry;
    entry.row.classList.add("active");
    panePath.textContent = entry.right;
    panePath.title = entry.right;
    paneStats.replaceChildren();

    const key = `${entry.left}\u0000${entry.right}`;
    const cached = cache.get(key);
    if (cached) {
      if ("error" in cached) paneBody.replaceChildren(hint(cached.error));
      else showPair(cached);
      return;
    }
    if (binaryKindOf(entry.right) !== null) {
      const text = "二进制文件，无法预览差异";
      cache.set(key, { error: text });
      paneBody.replaceChildren(hint(text));
      return;
    }

    // 连续点击不同文件时只采用最后一次结果，避免旧请求覆盖新预览
    const id = (request += 1);
    paneBody.replaceChildren(hint("读取中…"));
    try {
      const [headText, workingText] = await Promise.all([
        readRevision(joinRoot(entry.left), "HEAD"),
        readWorking(joinRoot(entry.right)),
      ]);
      const pair: PairResult = { head: headText, working: workingText };
      cache.set(key, pair);
      if (id !== request) return;
      showPair(pair);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      cache.set(key, { error: text });
      if (id === request) paneBody.replaceChildren(hint(text));
    }
  };

  // 提交信息直接放在清单里，省掉再弹一次输入框
  const msgLabel = document.createElement("label");
  msgLabel.style.cssText =
    "display:flex;flex-direction:column;gap:4px;margin:10px 0 2px;font-size:12px;";
  const msgTitle = document.createElement("span");
  msgTitle.textContent = "提交信息";
  const msgInput = document.createElement("input");
  msgInput.type = "text";
  msgInput.placeholder = "填写提交信息，回车即提交";
  msgInput.style.cssText =
    "padding:4px 6px;font:inherit;color:inherit;background:transparent;border:1px solid var(--border, #555);border-radius:4px;";
  msgLabel.append(msgTitle, msgInput);
  wrap.append(msgLabel);

  // ---- 目录树：按完整路径层级折叠，文件夹复选框级联到子文件 ----
  interface LeafNode {
    kind: "file";
    name: string;
    /** 悬停提示：porcelain 的完整描述（重命名时含旧路径） */
    title: string;
    line: string;
    left: string;
    right: string;
  }
  interface DirNode {
    kind: "dir";
    name: string;
    dirPath: string;
    children: TreeNode[];
    /** 渲染后回填：该目录下所有文件，供级联勾选与半选状态使用 */
    leaves: PickerEntry[];
  }
  type TreeNode = DirNode | LeafNode;

  const rootNodes: TreeNode[] = [];
  const dirNodes = new Map<string, DirNode>();
  for (const line of changes) {
    const paths = parseStatusPaths(line);
    const segments = paths.right.split("/").filter(Boolean);
    const fileName = segments.pop() ?? paths.right;
    let children = rootNodes;
    let prefix = "";
    for (const segment of segments) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      let dir = dirNodes.get(prefix);
      if (!dir) {
        dir = { kind: "dir", name: segment, dirPath: prefix, children: [], leaves: [] };
        dirNodes.set(prefix, dir);
        children.push(dir);
      }
      children = dir.children;
    }
    children.push({
      kind: "file",
      name: fileName,
      title: line.slice(2),
      line,
      left: paths.left,
      right: paths.right,
    });
  }

  const sortNodes = (nodes: TreeNode[]): void => {
    nodes.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    });
    for (const node of nodes) if (node.kind === "dir") sortNodes(node.children);
  };
  sortNodes(rootNodes);

  interface FolderView {
    box: HTMLInputElement;
    caret: HTMLSpanElement;
    childWrap: HTMLDivElement;
    expanded: boolean;
  }
  const folderViews: { node: DirNode; view: FolderView }[] = [];

  const syncCount = () => {
    const picked = entries.filter((entry) => entry.box.checked).length;
    count.textContent = `已选 ${picked} / ${entries.length}`;
    allBox.checked = picked === entries.length;
    allBox.indeterminate = picked > 0 && picked < entries.length;
    // 文件夹：全选 / 半选 / 未选 三态
    for (const { node, view } of folderViews) {
      const total = node.leaves.length;
      const on = node.leaves.filter((leaf) => leaf.box.checked).length;
      view.box.checked = total > 0 && on === total;
      view.box.indeterminate = on > 0 && on < total;
    }
  };

  const buildFileRow = (node: LeafNode, depth: number): PickerEntry => {
    const row = document.createElement("div");
    row.className = "commit-row";
    row.style.paddingLeft = `${8 + depth * 14}px`;

    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    box.dataset.path = node.right;
    box.addEventListener("change", syncCount);

    const badge = document.createElement("span");
    const code = node.line.slice(0, 2);
    badge.textContent = code;
    badge.style.cssText = `color:${statusColor(code)};font-weight:600;white-space:pre;`;

    const name = document.createElement("span");
    name.className = "commit-name";
    name.textContent = node.name;
    name.title = node.title;

    row.append(box, badge, name);
    const entry: PickerEntry = { left: node.left, right: node.right, row, box };
    // 勾选与预览互不影响：点复选框本身不切换预览
    row.addEventListener("click", (event) => {
      if ((event.target as HTMLElement).tagName === "INPUT") return;
      void select(entry);
    });
    return entry;
  };

  /** 递归渲染，返回该子树里的全部文件（供上级目录级联） */
  const renderNodes = (nodes: TreeNode[], depth: number, host: HTMLElement): PickerEntry[] => {
    const collected: PickerEntry[] = [];
    for (const node of nodes) {
      if (node.kind === "file") {
        const entry = buildFileRow(node, depth);
        host.append(entry.row);
        entries.push(entry);
        collected.push(entry);
        continue;
      }

      const row = document.createElement("div");
      row.className = "commit-row commit-dir";
      row.style.paddingLeft = `${8 + depth * 14}px`;
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = true;
      const caret = document.createElement("span");
      caret.className = "commit-caret";
      caret.textContent = "▾";
      const name = document.createElement("span");
      name.className = "commit-name";
      name.textContent = `${node.name}/`;
      name.title = node.dirPath;
      row.append(box, caret, name);

      const childWrap = document.createElement("div");
      childWrap.className = "commit-children";
      host.append(row, childWrap);

      const view: FolderView = { box, caret, childWrap, expanded: true };
      folderViews.push({ node, view });
      const leaves = renderNodes(node.children, depth + 1, childWrap);
      node.leaves = leaves;
      collected.push(...leaves);

      // 点箭头或名称区域折叠/展开；复选框只负责级联勾选
      row.addEventListener("click", (event) => {
        if ((event.target as HTMLElement).tagName === "INPUT") return;
        view.expanded = !view.expanded;
        childWrap.hidden = !view.expanded;
        caret.textContent = view.expanded ? "▾" : "▸";
      });
      box.addEventListener("change", () => {
        for (const leaf of node.leaves) leaf.box.checked = box.checked;
        syncCount();
      });
    }
    return collected;
  };

  renderNodes(rootNodes, 0, list);

  // 文件树多选进入：按选中的文件/目录预勾选（目录视为其下全部文件）
  const selectedNorm = preselect.map((path) => normalizePath(path).replace(/\/+$/, ""));
  if (selectedNorm.length > 0) {
    const inSelection = (relPath: string): boolean => {
      const abs = normalizePath(joinRoot(relPath));
      return selectedNorm.some((sel) => abs === sel || abs.startsWith(`${sel}/`));
    };
    const matched = entries.filter((entry) => inSelection(entry.right));
    if (matched.length > 0) {
      const pickedSet = new Set(matched);
      for (const entry of entries) entry.box.checked = pickedSet.has(entry);
    }
  }

  allBox.addEventListener("change", () => {
    for (const entry of entries) entry.box.checked = allBox.checked;
    syncCount();
  });
  syncCount();
  if (entries[0]) void select(entries[0]);

  // 回车等价于点「继续提交」；输入法组字中的回车不当作确认
  msgInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      closeModal("ok");
    }
  });

  return {
    element: wrap,
    selected: () =>
      entries
        .filter((entry) => entry.box.checked)
        .map((entry) => entry.right)
        .filter((path) => path.length > 0),
    message: () => msgInput.value.trim(),
    focusMessage: () => msgInput.focus(),
    cleanup: () => {
      const card = cardOf();
      if (card) {
        card.classList.remove("commit-max");
        card.style.transform = "";
        card.style.width = "";
        card.style.height = "";
      }
      offset = { x: 0, y: 0 };
      savedSize = null;
    },
  };
}

async function commitAllChanges(
  dir: string,
  scopeDir?: string,
  preselect: string[] = [],
): Promise<void> {
  // 存成局部常量：多个 await 之后模块级变量的类型收窄会失效
  const shell = terminal;
  if (!shell) return;
  // porcelain 的路径始终相对仓库根；若在文件所在子目录执行 add，
  // 根相对路径会被再拼一层（ai/x/data/a.json → data/ai/...）。统一在仓库根执行
  const repo = await invoke<GitRepoInfo | null>("git_repo_info", { path: dir }).catch(
    () => null,
  );
  const workRoot = repo?.root ?? dir;
  // 目录行右键进入时只列该目录（含子目录）的改动；其余入口不限范围
  const scope = scopeDir ? repoRelative(workRoot, scopeDir) : "";
  let changes = await invoke<string[]>("git_status", { path: workRoot }).catch(
    () => [] as string[],
  );
  if (scope) {
    changes = changes.filter((line) => {
      const paths = parseStatusPaths(line);
      return inScope(paths.right, scope) || inScope(paths.left, scope);
    });
  }
  if (changes.length === 0) {
    await message(
      scope ? `“${scope}”目录下没有可提交的改动。` : "没有可提交的改动（工作区是干净的）。",
    );
    return;
  }
  const picker = buildChangePicker(changes, workRoot, scope ? `${scope}/` : "", preselect);
  try {
    // 清单与提交信息在同一个弹窗里；勾选或信息为空时提示后重新打开，保留已填状态
    let picked: string[] = [];
    let text = "";
    for (;;) {
      const answer = ask(picker.element, [
        { label: "继续提交", value: "ok", primary: true },
        { label: "取消", value: "cancel" },
      ]);
      picker.focusMessage();
      if ((await answer) !== "ok") return;
      // 弹窗只是隐藏、DOM 还在，关闭后照常读取勾选与输入结果
      picked = picker.selected();
      text = picker.message();
      if (picked.length === 0) {
        await message("请至少勾选一个文件。");
        continue;
      }
      if (!text) {
        await message("请填写提交信息。");
        continue;
      }
      break;
    }
    // 先清空暂存区，再只暂存勾选的文件，避免把未勾选的改动一起提交出去
    const args = picked.map((path) => shell.quoteArg(path)).join(" ");
    await shell.run(workRoot, [
      "git reset --quiet",
      `git add -- ${args}`,
      `git commit -m ${shell.quoteArg(text)}`,
    ]);
    // 命令是打进终端的，拿不到完成回调：稍等一拍再刷新文件树颜色
    window.setTimeout(() => refreshGitStatus(), 1500);
  } finally {
    picker.cleanup();
  }
}
