import { invoke } from "@tauri-apps/api/core";
import { app } from "../app/app-context";
import { showContextMenu } from "./context-menu";
import { ask, message } from "./dialogs";
import { ensureEditMode, openPath } from "../files/file-open";
import { showFolderMenu, gitEntriesFor } from "../git/git-menu";
import type { MenuEntry } from "./context-menu";
import type { LineSearchHit } from "../core/line-search-types";
import { splitPath } from "../core/paths";
import {
  addPinned,
  getPinned,
  isQuickAccessCollapsed,
  isSearchVisible,
  movePinned,
  QUICK_ACCESS_CHANGED,
  removePinned,
  toggleQuickAccessCollapsed,
  toggleSearchVisible,
} from "../app/session-state";
import { showTransientStatus } from "./statusbar";
import { normalizePath } from "../core/format";

interface SidebarDeps {
  /** 标签栏的文件树按钮在无工作区时会直接打开选目录对话框 */
  openFolder(): Promise<void>;
}

let deps: SidebarDeps;

const IS_MAC = navigator.userAgent.includes("Mac OS X");

export function initSidebar(d: SidebarDeps): void {
  deps = d;
}

// 侧栏是否被用户手动收起；与“有没有打开文件夹”分开，避免收起后找不到入口
let treeCollapsed = false;

const sidebar = document.getElementById("sidebar") as HTMLElement;
const sidebarResizer = document.getElementById("sidebar-resizer") as HTMLDivElement;
const rootCrumbs = document.getElementById("root-crumbs") as HTMLDivElement;
const rootUpButton = document.getElementById("root-up") as HTMLButtonElement;
const fileTreeHost = document.getElementById("file-tree") as HTMLDivElement;

// 面包屑空白处右键：作用于当前工作区根；逐级按钮自己会拦截并弹对应目录的菜单
rootCrumbs.addEventListener("contextmenu", (event) => {
  const root = app.tree.currentRoot;
  if (!root) return;
  event.preventDefault();
  void showFolderMenu(root, event);
});

/* ---- 资源管理器搜索（文件名 / 全文） ---- */

interface SearchHit {
  path: string;
  name: string;
  depth: number;
}

/** 全文搜索命中的一行 */
interface ContentHit {
  path: string;
  name: string;
  line: number;
  text: string;
}

/** 搜索模式：名称只扫文件名，内容则逐行读文本 */
type SearchMode = "name" | "content";

/** 深度下拉：值是额外下探的子目录层数，0 表示只看起点这一层 */
const SEARCH_DEPTHS: Array<[value: string, label: string]> = [
  ["0", "1 层"],
  ["1", "2 层"],
  ["2", "3 层"],
  ["4", "5 层"],
  ["99999", "不限"],
];

const searchWrap = document.createElement("div");
searchWrap.className = "tree-search";

const searchTop = document.createElement("div");
searchTop.className = "tree-search-top";

// 模式按钮同时承担入口提示：名称 / 全文
const modeButton = document.createElement("button");
modeButton.type = "button";
modeButton.className = "tree-search-mode";
modeButton.title = "切换搜索模式：文件名 / 全文";

const searchInput = document.createElement("input");
searchInput.className = "tree-search-input";
searchInput.type = "search";

const searchOptions = document.createElement("div");
searchOptions.className = "tree-search-opts";

const depthSelect = document.createElement("select");
depthSelect.className = "tree-search-depth";
depthSelect.title = "搜索深度";
for (const [value, label] of SEARCH_DEPTHS) {
  const option = document.createElement("option");
  option.value = value;
  option.textContent = label;
  depthSelect.append(option);
}
depthSelect.value = "0";

// 全文搜索的两个开关，名称模式隐藏
const caseButton = document.createElement("button");
caseButton.type = "button";
caseButton.className = "tree-search-opt";
caseButton.textContent = "Aa";
caseButton.title = "区分大小写";

const regexButton = document.createElement("button");
regexButton.type = "button";
regexButton.className = "tree-search-opt";
regexButton.textContent = ".*";
regexButton.title = "使用正则表达式";

const searchResults = document.createElement("div");
searchResults.className = "tree-search-results";
searchResults.hidden = true;

searchTop.append(modeButton, searchInput);
searchOptions.append(depthSelect, caseButton, regexButton);
searchWrap.append(searchTop, searchOptions);
sidebar.insertBefore(searchWrap, fileTreeHost);
sidebar.insertBefore(searchResults, fileTreeHost);

/* ---- 快速访问：固定的常用目录 ---- */

const quickWrap = document.createElement("div");
quickWrap.className = "tree-quick";

const quickHead = document.createElement("div");
quickHead.className = "tree-quick-head";
quickHead.title = "快速访问：单击切换工作区，右键可取消固定";

const quickTwisty = document.createElement("span");
quickTwisty.className = "tree-quick-twisty";

const quickTitle = document.createElement("span");
quickTitle.className = "tree-quick-title";
quickTitle.textContent = "快速访问";

const quickAdd = document.createElement("button");
quickAdd.type = "button";
quickAdd.className = "tree-quick-add";
quickAdd.textContent = "+";
quickAdd.title = "固定一个常用目录";

// 「此电脑」入口：随时可切到盘符浏览视图（Windows 资源管理器的「此电脑」/访达的位置）
const computerButton = document.createElement("button");
computerButton.type = "button";
computerButton.className = "tree-quick-add";
computerButton.textContent = "⌂";
computerButton.title = IS_MAC ? "浏览文件系统（磁盘与挂载卷）" : "浏览此电脑（盘符列表）";
computerButton.addEventListener("click", () => {
  app.tree.showComputer();
  syncSidebar();
});
quickHead.append(quickTwisty, quickTitle, computerButton, quickAdd);

const quickList = document.createElement("div");
quickList.className = "tree-quick-list";
quickWrap.append(quickHead, quickList);
sidebar.insertBefore(quickWrap, searchWrap);

/** 没有工作区时的占位提示：侧栏仍可用来点固定目录 */
const treeEmpty = document.createElement("div");
treeEmpty.className = "tree-empty";
treeEmpty.hidden = true;
const emptyTitle = document.createElement("div");
emptyTitle.className = "tree-empty-title";
emptyTitle.textContent = "还没有打开文件夹";
const emptyHint = document.createElement("div");
emptyHint.className = "tree-empty-hint";
emptyHint.textContent = "点击上方 + 固定常用目录，或打开一个文件夹开始浏览";
const emptyOpen = document.createElement("button");
emptyOpen.type = "button";
emptyOpen.className = "tree-empty-open";
emptyOpen.textContent = "打开文件夹…";
emptyOpen.addEventListener("click", () => void deps.openFolder());
// 没有工作区时的另一个入口：直接浏览此电脑盘符（Mac 为文件系统根与挂载卷）
const emptyComputer = document.createElement("button");
emptyComputer.type = "button";
emptyComputer.className = "tree-empty-open";
emptyComputer.textContent = IS_MAC ? "浏览文件系统" : "浏览此电脑";
emptyComputer.addEventListener("click", () => {
  app.tree.showComputer();
  syncSidebar();
});
treeEmpty.append(emptyTitle, emptyHint, emptyOpen, emptyComputer);
sidebar.insertBefore(treeEmpty, fileTreeHost);

/** 「工作区」分组标题：与快速访问形成两个明确小节，搜索框归到工作区下 */
const treeGroupHead = document.createElement("div");
treeGroupHead.className = "tree-group-head";
// 占位与快速访问的折叠箭头等宽，两个分组标题的文字左缘对齐
const groupSpacer = document.createElement("span");
groupSpacer.className = "tree-quick-twisty";
const groupTitle = document.createElement("span");
groupTitle.className = "tree-quick-title";
groupTitle.textContent = "工作区";
// 搜索区默认收起，靠这个开关唤出；样式复用快速访问的 "+" 按钮
const searchToggle = document.createElement("button");
searchToggle.type = "button";
searchToggle.className = "tree-quick-add tree-search-toggle";
searchToggle.textContent = "⌕";
searchToggle.title = "显示/隐藏文件搜索";
searchToggle.addEventListener("click", () => {
  const visible = toggleSearchVisible();
  applySearchVisibility(visible);
  if (visible) searchInput.focus();
  else resetSearch();
});
treeGroupHead.append(groupSpacer, groupTitle, searchToggle);
treeGroupHead.hidden = true;
sidebar.insertBefore(treeGroupHead, searchWrap);

/** 同步搜索区与开关按钮的显隐状态 */
function applySearchVisibility(visible: boolean): void {
  searchWrap.hidden = !visible;
  searchToggle.classList.toggle("active", visible);
}

/** 目录最后一段名字，用于快速访问行标题 */
function dirName(path: string): string {
  const segments = path.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? path;
}

/** 固定目录可能已在外部被删除：先校验再切换，失效时询问是否移除 */
async function openPinned(path: string): Promise<void> {
  const exists = await invoke<boolean>("path_exists", { path }).catch(() => false);
  if (!exists) {
    const choice = await ask(`目录不存在：\n${path}\n\n是否从快速访问中移除？`, [
      { label: "移除", value: "remove", primary: true },
      { label: "取消", value: "cancel" },
    ]);
    if (choice === "remove") removePinned(path);
    return;
  }
  await changeRoot(path);
}

function revealPinned(path: string): void {
  void invoke("reveal_in_file_manager", { path }).catch((error) =>
    void message(`无法打开文件管理器：\n${error}`),
  );
}

/** 快速访问右键菜单；Git 子菜单放最下面，与文件树菜单保持一致 */
async function showQuickMenu(path: string, event: MouseEvent): Promise<void> {
  // 先判断目录是否在 git 仓库下，再一次性弹出菜单，避免菜单弹出后又被替换而闪烁
  const gitEntries = await gitEntriesFor(path);
  const entries: MenuEntry[] = [
    { type: "item", label: "打开", action: () => void openPinned(path) },
    {
      type: "item",
      label: IS_MAC ? "在 Finder 中打开" : "在文件资源管理器中打开",
      action: () => revealPinned(path),
    },
    { type: "item", label: "在集成终端打开", action: () => void app.terminal.open(path) },
    // 与文件树菜单一致：复制完整路径到剪贴板，成败都有状态栏提示
    {
      type: "item",
      label: "复制路径",
      action: () =>
        navigator.clipboard.writeText(path).then(
          () => showTransientStatus("已复制路径"),
          () => showTransientStatus("复制路径失败"),
        ),
    },
    // 目录内容可能被外部程序改动：提供重读入口
    { type: "item", label: "刷新", action: () => void app.tree.refreshDir(path) },
    { type: "separator" },
    {
      type: "item",
      label: "取消固定",
      action: () => {
        removePinned(path);
      },
    },
  ];
  if (gitEntries.length > 0) {
    entries.push({ type: "separator" }, ...gitEntries);
  }
  showContextMenu(event.clientX, event.clientY, entries);
}

/**
 * 快速访问的拖拽排序用 pointer 事件自己实现：
 * 窗口开启了 Tauri 文件拖放（dragDropEnabled），Windows 上 WebView2 会把
 * HTML5 dragstart/drop 交给系统拖放处理而不触发，pointer 事件不受影响。
 */
interface QuickDragState {
  from: number;
  row: HTMLElement;
  startX: number;
  startY: number;
  moved: boolean;
}

let quickDrag: QuickDragState | null = null;
/** 刚结束拖拽的时间：抑制拖拽后误触发的 click，避免改完顺序又切目录 */
let quickDragEndedAt = 0;

function clearQuickDropMarks(): void {
  for (const row of Array.from(quickList.querySelectorAll<HTMLElement>(".tree-quick-row"))) {
    row.classList.remove("drop-before", "drop-after");
  }
}

/** 指针纵坐标对应的插入位置（原列表下标，0 ~ 长度） */
function quickDropPosition(clientY: number): number {
  const rows = Array.from(quickList.querySelectorAll<HTMLElement>(".tree-quick-row"));
  for (let index = 0; index < rows.length; index += 1) {
    const rect = rows[index].getBoundingClientRect();
    if (clientY < rect.top + rect.height / 2) return index;
  }
  return rows.length;
}

function markQuickDrop(pos: number): void {
  clearQuickDropMarks();
  const rows = Array.from(quickList.querySelectorAll<HTMLElement>(".tree-quick-row"));
  if (rows.length === 0) return;
  if (pos >= rows.length) rows[rows.length - 1].classList.add("drop-after");
  else rows[pos].classList.add("drop-before");
}

function stopQuickDragListeners(): void {
  window.removeEventListener("pointermove", onQuickDragMove);
  window.removeEventListener("pointerup", onQuickDragEnd);
  window.removeEventListener("pointercancel", onQuickDragCancel);
}

function onQuickDragMove(event: PointerEvent): void {
  const drag = quickDrag;
  if (!drag) return;
  // 漏掉 pointerup 时（例如松手在窗口外）按已取消处理，避免下次移动误排序
  if (event.buttons === 0) {
    onQuickDragCancel();
    return;
  }
  // 超过几个像素才算拖拽，否则普通点击会被当成原地拖放
  if (!drag.moved) {
    if (
      Math.abs(event.clientX - drag.startX) < 5 &&
      Math.abs(event.clientY - drag.startY) < 5
    ) {
      return;
    }
    drag.moved = true;
    drag.row.classList.add("dragging");
  }
  markQuickDrop(quickDropPosition(event.clientY));
}

function onQuickDragEnd(event: PointerEvent): void {
  const drag = quickDrag;
  if (!drag) return;
  stopQuickDragListeners();
  drag.row.classList.remove("dragging");
  const pos = drag.moved ? quickDropPosition(event.clientY) : -1;
  clearQuickDropMarks();
  quickDrag = null;
  if (pos < 0) return;
  quickDragEndedAt = Date.now();
  movePinned(drag.from, pos);
}

function onQuickDragCancel(): void {
  stopQuickDragListeners();
  quickDrag?.row.classList.remove("dragging");
  clearQuickDropMarks();
  quickDrag = null;
}

function renderQuickAccess(): void {
  const items = getPinned();
  // 没有固定项时整块隐藏，不给空列表占地方
  quickWrap.hidden = items.length === 0;
  if (items.length === 0) return;

  const collapsed = isQuickAccessCollapsed();
  quickTwisty.textContent = collapsed ? "▸" : "▾";
  quickList.hidden = collapsed;
  quickList.replaceChildren();

  const root = app.tree.currentRoot;
  const rootKey = root ? normalizePath(root) : "";
  items.forEach((path, index) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "tree-quick-row";
    row.title = path;
    if (rootKey && normalizePath(path) === rootKey) row.classList.add("active");

    const icon = document.createElement("span");
    icon.className = "tree-quick-icon";
    icon.textContent = "📌";
    const name = document.createElement("span");
    name.className = "tree-quick-name";
    name.textContent = dirName(path);
    row.append(icon, name);

    row.addEventListener("click", () => {
      // 拖拽结束时浏览器仍可能补一次 click，这里短暂忽略
      if (Date.now() - quickDragEndedAt < 250) return;
      void openPinned(path);
    });
    row.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void showQuickMenu(path, event);
    });

    row.addEventListener("pointerdown", (event) => {
      // 只接管左键；右键留给上下文菜单
      if (event.button !== 0) return;
      // 上一次拖拽若没有正常收尾，先清理
      if (quickDrag) onQuickDragCancel();
      quickDrag = {
        from: index,
        row,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
      };
      window.addEventListener("pointermove", onQuickDragMove);
      window.addEventListener("pointerup", onQuickDragEnd);
      window.addEventListener("pointercancel", onQuickDragCancel);
    });

    quickList.append(row);
  });
}

async function pickPinnedFolder(): Promise<void> {
  try {
    const picked = await invoke<string | null>("pick_open_folder");
    if (!picked) return;
    if (addPinned(picked)) showTransientStatus(`已固定：${dirName(picked)}`);
    else showTransientStatus("该目录已在快速访问中");
  } catch (error) {
    await message(`选择目录失败：\n${error}`);
  }
}

quickHead.addEventListener("click", (event) => {
  if (event.target === quickAdd) return;
  toggleQuickAccessCollapsed();
  renderQuickAccess();
});
quickAdd.addEventListener("click", (event) => {
  event.stopPropagation();
  void pickPinnedFolder();
});

// 菜单或选择框修改固定项后统一由侧栏刷新显隐与列表
window.addEventListener(QUICK_ACCESS_CHANGED, () => syncSidebar());

let mode: SearchMode = "name";
let caseSensitive = false;
let useRegex = false;

/** 按当前模式切换占位符与可见选项 */
function syncSearchMode(): void {
  const content = mode === "content";
  modeButton.textContent = content ? "全文" : "名称";
  modeButton.classList.toggle("active", content);
  searchInput.placeholder = content ? "搜索文件内容" : "搜索文件名";
  depthSelect.hidden = content;
  caseButton.hidden = !content;
  regexButton.hidden = !content;
  caseButton.classList.toggle("active", caseSensitive);
  regexButton.classList.toggle("active", useRegex);
}

let searchTimer: number | undefined;
/** 请求令牌：连续输入时只认最后一次结果，避免旧结果覆盖新结果 */
let searchToken = 0;
let lastSearchRoot: string | null = null;

/** 退出搜索并恢复目录树 */
function resetSearch(): void {
  searchToken += 1;
  if (searchTimer !== undefined) {
    window.clearTimeout(searchTimer);
    searchTimer = undefined;
  }
  searchInput.value = "";
  searchResults.replaceChildren();
  searchResults.hidden = true;
  fileTreeHost.hidden = false;
}

function renderSearchEmpty(text: string): void {
  searchResults.replaceChildren();
  const tip = document.createElement("div");
  tip.className = "tree-search-empty";
  tip.textContent = text;
  searchResults.append(tip);
  searchResults.hidden = false;
  fileTreeHost.hidden = true;
}

async function runSearch(): Promise<void> {
  const keyword = searchInput.value.trim();
  if (!keyword) return;
  if (mode === "content") await runContentSearch(keyword);
  else await runNameSearch(keyword);
}

async function runNameSearch(keyword: string): Promise<void> {
  const base = app.tree.searchBase;
  if (!base) return;
  const token = ++searchToken;
  try {
    const hits = await invoke<SearchHit[]>("search_files", {
      root: base,
      keyword,
      maxDepth: Number(depthSelect.value),
    });
    if (token !== searchToken) return;
    renderSearchResults(hits);
  } catch (error) {
    if (token !== searchToken) return;
    renderSearchEmpty(`搜索失败：${error}`);
  }
}

async function runContentSearch(keyword: string): Promise<void> {
  // 全文搜索面向整个工作区，避免只在当前文件所在子目录里找
  const root = app.tree.currentRoot;
  if (!root) return;
  const token = ++searchToken;
  renderSearchEmpty("正在搜索…");
  try {
    const hits = await invoke<ContentHit[]>("search_content", {
      root,
      query: keyword,
      caseSensitive,
      useRegex,
    });
    if (token !== searchToken) return;
    renderContentResults(hits);
  } catch (error) {
    if (token !== searchToken) return;
    renderSearchEmpty(`搜索失败：${error}`);
  }
}

function renderSearchResults(hits: SearchHit[]): void {
  searchResults.replaceChildren();
  const head = document.createElement("div");
  head.className = "tree-search-count";
  head.textContent = hits.length > 0 ? `找到 ${hits.length} 个文件` : "没有匹配的文件";
  searchResults.append(head);

  for (const hit of hits) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "tree-search-row";
    row.title = hit.path;

    const name = document.createElement("span");
    name.className = "tree-search-name";
    name.textContent = hit.name;

    const dir = document.createElement("span");
    dir.className = "tree-search-dir";
    // 展示结果所在目录，便于区分同名文件
    const parent = hit.path.slice(0, hit.path.length - hit.name.length);
    dir.textContent = parent.replace(/[\\/]+$/, "") || ".";

    row.append(name, dir);
    row.addEventListener("click", () => {
      // 打开后收起搜索，让目录树恢复并定位到该文件
      resetSearch();
      void openPath(hit.path).then(() => app.tree.markActive(hit.path));
    });
    searchResults.append(row);
  }
  searchResults.hidden = false;
  fileTreeHost.hidden = true;
}

/** 全文搜索结果按文件分组：同一文件只显示一次文件名，下面跟各行命中 */
function renderContentResults(hits: ContentHit[]): void {
  if (hits.length === 0) {
    renderSearchEmpty(`没有找到包含“${searchInput.value.trim()}”的内容`);
    return;
  }
  searchResults.replaceChildren();
  const fileCount = new Set(hits.map((hit) => hit.path)).size;
  const head = document.createElement("div");
  head.className = "tree-search-count";
  head.textContent = `${hits.length} 处匹配，${fileCount} 个文件`;
  searchResults.append(head);

  let lastPath = "";
  for (const hit of hits) {
    if (hit.path !== lastPath) {
      lastPath = hit.path;
      const fileRow = document.createElement("button");
      fileRow.type = "button";
      fileRow.className = "tree-search-file";
      fileRow.title = hit.path;
      fileRow.textContent = hit.name;
      fileRow.addEventListener("click", () => void openContentHit(hit));
      searchResults.append(fileRow);
    }

    const row = document.createElement("button");
    row.type = "button";
    row.className = "tree-search-hit";
    row.title = `${hit.path}:${hit.line}`;

    const lineNo = document.createElement("span");
    lineNo.className = "tree-search-line";
    lineNo.textContent = String(hit.line);

    const text = document.createElement("span");
    text.className = "tree-search-text";
    text.textContent = hit.text || "（空行）";

    row.append(lineNo, text);
    row.addEventListener("click", () => void openContentHit(hit));
    searchResults.append(row);
  }
  searchResults.hidden = false;
  fileTreeHost.hidden = true;
}

/** 侧栏命中行：类型已迁到 line-search-types，这里重新导出保持既有引用路径可用 */
export type { LineSearchHit };

/** 供大文件浏览复用：把整文件搜索命中渲染到侧栏，点击回调行号与行首偏移 */
export function showLineSearchResults(
  title: string,
  hits: LineSearchHit[],
  onPick: (hit: LineSearchHit) => void,
): void {
  // 外部结果优先，作废侧栏进行中的搜索请求，避免旧结果把它覆盖掉
  searchToken += 1;
  if (hits.length === 0) {
    renderSearchEmpty(title);
    expandSidebar();
    return;
  }
  searchResults.replaceChildren();
  const head = document.createElement("div");
  head.className = "tree-search-count";
  head.textContent = title;
  searchResults.append(head);

  for (const hit of hits) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "tree-search-hit";
    row.title = `第 ${hit.line} 行`;

    const lineNo = document.createElement("span");
    lineNo.className = "tree-search-line";
    lineNo.textContent = hit.label ?? String(hit.line);

    const text = document.createElement("span");
    text.className = "tree-search-text";
    text.textContent = hit.text || "（空行）";

    row.append(lineNo, text);
    row.addEventListener("click", () => onPick(hit));
    searchResults.append(row);
  }
  searchResults.hidden = false;
  fileTreeHost.hidden = true;
  expandSidebar();
}

/** 打开命中文件并跳到对应行；全文搜索结果保留，方便连续查看多处命中 */
async function openContentHit(hit: ContentHit): Promise<void> {
  await openPath(hit.path);
  // 预览型/二进制标签先切回编辑模式，否则跳行后看不到光标
  if (!ensureEditMode()) return;
  app.editor.gotoLine(hit.line);
  app.tree.markActive(hit.path);
}

function scheduleSearch(): void {
  if (searchTimer !== undefined) window.clearTimeout(searchTimer);
  if (!searchInput.value.trim()) {
    resetSearch();
    return;
  }
  searchTimer = window.setTimeout(() => {
    searchTimer = undefined;
    void runSearch();
  }, 250);
}

/** 切换模式后旧结果不再适用：清空并按当前关键字重搜 */
function switchMode(next: SearchMode): void {
  if (mode === next) return;
  mode = next;
  syncSearchMode();
  const keyword = searchInput.value.trim();
  searchToken += 1;
  searchResults.replaceChildren();
  searchResults.hidden = true;
  fileTreeHost.hidden = false;
  if (keyword) void runSearch();
}

modeButton.addEventListener("click", () =>
  switchMode(mode === "name" ? "content" : "name"),
);
caseButton.addEventListener("click", () => {
  caseSensitive = !caseSensitive;
  syncSearchMode();
  if (searchInput.value.trim()) void runSearch();
});
regexButton.addEventListener("click", () => {
  useRegex = !useRegex;
  syncSearchMode();
  if (searchInput.value.trim()) void runSearch();
});
searchInput.addEventListener("input", scheduleSearch);
depthSelect.addEventListener("change", () => {
  if (searchInput.value.trim()) void runSearch();
});
searchInput.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    resetSearch();
    return;
  }
  if (event.key === "Enter") {
    event.preventDefault();
    searchResults
      .querySelector<HTMLButtonElement>(".tree-search-hit, .tree-search-row")
      ?.click();
  }
});

syncSearchMode();

/** Ctrl+Shift+H：打开侧栏并聚焦全文搜索 */
export function focusContentSearch(): void {
  if (!app.tree.currentRoot) {
    showTransientStatus("请先打开文件夹，再进行全文搜索");
    return;
  }
  expandSidebar();
  // 搜索区可能被 ⌕ 开关收起了，快捷键入口要自动展开
  if (!isSearchVisible()) applySearchVisibility(toggleSearchVisible());
  if (mode !== "content") switchMode("content");
  searchInput.focus();
  searchInput.select();
}

/** 展开侧栏并刷新面包屑（打开文件夹、切换工作区时用） */
export function expandSidebar(): void {
  treeCollapsed = false;
  syncSidebar();
  // 侧栏收起期间切过标签也照样回到当前文件
  app.tree.scrollToActive();
}

/** 只收起侧栏、保留工作区，随时可通过标签栏的 ☰ 或 Ctrl+Shift+E 唤回 */
export function collapseSidebar(): void {
  treeCollapsed = true;
  syncSidebar();
}

/** 侧栏在有工作区或固定目录时显示，顶部面包屑展示当前根的路径 */
export function syncSidebar(): void {
  const { tree } = app;
  const root = tree.currentRoot;
  // 工作区切换后，上一次的搜索结果已经没有意义
  if (root !== lastSearchRoot) {
    lastSearchRoot = root;
    resetSearch();
  }
  // 有工作区、有固定目录或处于此电脑视图都显示侧栏，未打开文件夹时仍能直达常用目录
  const visible =
    !treeCollapsed && (root !== null || getPinned().length > 0 || tree.isComputerMode);
  sidebar.hidden = !visible;
  // 拖动条与侧栏同进同退，放在 JS 里控制避免依赖 DOM 相邻顺序
  sidebarResizer.hidden = !visible;
  // 此电脑视图：文件树区域显示盘符浏览，不显示空状态提示
  if (app.tree.isComputerMode) {
    searchWrap.hidden = true;
    fileTreeHost.hidden = false;
    treeEmpty.hidden = true;
    treeGroupHead.hidden = true;
  } else if (root === null) {
    // 没有工作区时搜索缺少起点，隐藏搜索框与空树，改为空状态提示
    searchWrap.hidden = true;
    fileTreeHost.hidden = true;
    treeEmpty.hidden = false;
    treeGroupHead.hidden = true;
  } else {
    // 搜索区跟随开关状态：收起时只留 ⌕ 按钮在「工作区」标题右侧
    applySearchVisibility(isSearchVisible());
    treeEmpty.hidden = true;
    treeGroupHead.hidden = false;
  }
  renderQuickAccess();
  renderCrumbs();
}

function renderCrumbs(): void {
  const { tree } = app;
  const root = tree.currentRoot;
  rootCrumbs.replaceChildren();
  rootUpButton.disabled = true;
  // 此电脑视图：面包屑显示标题，上一级按钮无效
  if (tree.isComputerMode) {
    const crumb = document.createElement("button");
    crumb.className = "crumb current";
    crumb.textContent = IS_MAC ? "文件系统" : "此电脑";
    rootCrumbs.appendChild(crumb);
    return;
  }
  if (!root) return;

  const parts = splitPath(root);
  parts.forEach((part, index) => {
    if (index > 0) {
      const sep = document.createElement("span");
      sep.className = "crumb-sep";
      sep.textContent = "›";
      rootCrumbs.appendChild(sep);
    }
    const crumb = document.createElement("button");
    crumb.className = "crumb";
    crumb.textContent = part.label;
    crumb.title = part.path;
    if (index === parts.length - 1) {
      crumb.classList.add("current");
    } else {
      crumb.addEventListener("click", () => void changeRoot(part.path));
    }
    // 右键每一级都能看到该目录的新建、Git、终端、属性等操作
    crumb.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      void showFolderMenu(part.path, event);
    });
    rootCrumbs.appendChild(crumb);
  });
  rootUpButton.disabled = parts.length <= 1;
}

/** 切换工作区根：保留当前文件定位，往上走时不会丢失位置 */
export async function changeRoot(path: string): Promise<void> {
  const { tree, store } = app;
  if (normalizePath(path) === normalizePath(tree.currentRoot ?? "")) return;
  const activePath = store.active?.path ?? "";
  if (!(await tree.setRoot(path))) return;
  expandSidebar();
  // 文件仍在新的根之下时会自动展开到它，相当于「记住我刚才在哪」
  if (activePath) tree.markActive(activePath);
}

/** ↑ 按钮：切到当前根目录的上一级 */
export function goUpOneLevel(): void {
  const { tree } = app;
  const root = tree.currentRoot;
  if (!root) return;
  const parts = splitPath(root);
  if (parts.length <= 1) return;
  void changeRoot(parts[parts.length - 2].path);
}

/** 标签栏的文件树按钮：没打开文件夹时直接选目录，否则显示/收起侧栏 */
export async function toggleTree(): Promise<void> {
  const { tree } = app;
  // 没有工作区也没有固定目录时，☰ 直接进入选目录流程
  if (!tree.currentRoot && getPinned().length === 0) {
    await deps.openFolder();
    return;
  }
  treeCollapsed = !treeCollapsed;
  syncSidebar();
  if (!treeCollapsed) app.tree.scrollToActive();
}
