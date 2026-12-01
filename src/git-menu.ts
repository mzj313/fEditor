import { invoke } from "@tauri-apps/api/core";
import { showContextMenu, type MenuEntry } from "./context-menu";
import { ask, closeModal, message } from "./dialogs";
import type { FileTree, TreeEntry } from "./file-tree";
import { compareWithHead, restoreFile, showFileHistory, stageFile } from "./git-diff-actions";
import { refreshGitStatus, statusColor } from "./git-status";
import { parentDir } from "./paths";
import { addPinned, isPinned, removePinned } from "./session-state";
import { showTransientStatus } from "./statusbar";
import { binaryKindOf, normalizePath } from "./tabs";
import type { TerminalPanel } from "./terminal";
import { createEntry, createEntryIn, deleteEntry, renameEntry } from "./tree-files";
import { showProperties } from "./file-info";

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
  // Git 是受版本控制目录里的高频操作，按 IDEA 习惯放在靠上位置
  if (repo) {
    next();
    entries.push(...gitMenuEntries(target, logScope, entry));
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
    entries.push({ type: "item", label: "刷新", action: () => void tree?.refresh() });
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
  if (repo) {
    entries.push(...gitMenuEntries(dir, ".", null));
  }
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
  // 刷新只对当前工作区根有意义，祖先目录刷新的是树里看不到的内容
  if (normalizePath(dir) === normalizePath(tree.currentRoot ?? "")) {
    entries.push({ type: "item", label: "刷新", action: () => void tree?.refresh() });
  }

  showContextMenu(event.clientX, event.clientY, entries);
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

function gitMenuEntries(dir: string, logScope: string, entry: TreeEntry | null): MenuEntry[] {  // 菜单文字统一中文；会落到终端执行的项在括号里保留命令名，便于对照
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
    { type: "item", label: "提交改动…（git commit）", action: () => void commitAllChanges(dir) },
  );
  return [{ type: "submenu", label: "Git", entries }];
}

/** 按所选文件/目录查看提交历史；引号规则要等终端起来后才能确定 */
async function runGitLog(dir: string, scope: string): Promise<void> {
  if (!terminal) return;
  await terminal.open(dir);
  const filter = scope ? ` -- ${terminal.quoteArg(scope)}` : "";
  // --oneline 只有短 hash 和标题，看不到作者；显式指定格式补上作者与日期
  const format = terminal.quoteArg("%h %ad %an  %s");
  await terminal.run(dir, `git log --graph --date=short -20 --pretty=${format}${filter}`);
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
function parseStatusPath(line: string): string {
  // 格式固定为 "XY 路径"，第 3 个字符是分隔空格
  let rest = line.slice(3);
  // 重命名/复制写成 "旧 -> 新"，提交只需要新路径
  const arrow = rest.indexOf(" -> ");
  if (arrow >= 0) rest = rest.slice(arrow + 4);
  return rest.startsWith('"') && rest.endsWith('"')
    ? unquoteGitPath(rest.slice(1, -1))
    : rest;
}

interface ChangePicker {
  element: HTMLElement;
  /** 当前勾选的文件路径；弹窗关闭后仍可读取 */
  selected(): string[];
  /** 输入框里的提交信息（已去首尾空白） */
  message(): string;
  focusMessage(): void;
}

/** 把 git status --porcelain 的行渲染成带复选框的清单：状态码着色 + 文件路径 */
function buildChangePicker(changes: string[]): ChangePicker {
  const wrap = document.createElement("div");
  wrap.style.minWidth = "420px";

  const head = document.createElement("div");
  head.textContent = `本次改动共 ${changes.length} 个文件，勾选要提交的：`;
  head.style.marginBottom = "6px";
  wrap.append(head);

  const toolbar = document.createElement("div");
  toolbar.style.cssText =
    "display:flex;align-items:center;gap:12px;margin-bottom:6px;font-size:12px;";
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

  const list = document.createElement("div");
  list.style.cssText =
    "max-height:260px;overflow-y:auto;text-align:left;font-family:Consolas,monospace;font-size:12px;line-height:1.6;";
  wrap.append(list);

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

  const boxes: HTMLInputElement[] = [];
  const syncCount = () => {
    const picked = boxes.filter((box) => box.checked).length;
    count.textContent = `已选 ${picked} / ${boxes.length}`;
    allBox.checked = picked === boxes.length;
    allBox.indeterminate = picked > 0 && picked < boxes.length;
  };

  for (const line of changes) {
    const row = document.createElement("label");
    row.style.cssText = "display:flex;align-items:center;gap:6px;padding:1px 0;cursor:pointer;";

    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    box.dataset.path = parseStatusPath(line);
    box.addEventListener("change", syncCount);

    const badge = document.createElement("span");
    badge.textContent = line.slice(0, 2);
    badge.style.cssText = `color:${statusColor(line.slice(0, 2))};font-weight:600;white-space:pre;`;

    const name = document.createElement("span");
    name.textContent = line.slice(2);
    name.style.whiteSpace = "pre-wrap";

    row.append(box, badge, name);
    list.append(row);
    boxes.push(box);
  }

  allBox.addEventListener("change", () => {
    for (const box of boxes) box.checked = allBox.checked;
    syncCount();
  });
  syncCount();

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
      boxes
        .filter((box) => box.checked)
        .map((box) => box.dataset.path ?? "")
        .filter((path) => path.length > 0),
    message: () => msgInput.value.trim(),
    focusMessage: () => msgInput.focus(),
  };
}

async function commitAllChanges(dir: string): Promise<void> {
  // 存成局部常量：多个 await 之后模块级变量的类型收窄会失效
  const shell = terminal;
  if (!shell) return;
  // porcelain 的路径始终相对仓库根；若在文件所在子目录执行 add，
  // 根相对路径会被再拼一层（ai/x/data/a.json → data/ai/...）。统一在仓库根执行
  const repo = await invoke<GitRepoInfo | null>("git_repo_info", { path: dir }).catch(
    () => null,
  );
  const workRoot = repo?.root ?? dir;
  // 提交前先展示改动清单，让用户勾选这次提交包含哪些文件
  const changes = await invoke<string[]>("git_status", { path: workRoot }).catch(
    () => [] as string[],
  );
  if (changes.length === 0) {
    await message("没有可提交的改动（工作区是干净的）。");
    return;
  }
  const picker = buildChangePicker(changes);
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
}
