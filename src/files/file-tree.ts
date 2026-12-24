import { invoke } from "@tauri-apps/api/core";
import { attachHoverInfo, hideHoverInfo } from "./file-info";
import {
  dirStatusColor,
  fileStatusColor,
  GIT_STATUS_CHANGED,
  loadGitStatus,
} from "../git/git-status";
import { normalizePath } from "../core/format";
import type { TreeEntry } from "../core/tree-types";

// 类型定义已迁到 tree-types，这里重新导出保持既有引用路径可用
export type { TreeEntry };

interface RootInfo {
  path: string;
  name: string;
}

/** 单击复用当前标签，双击新开标签 */
export type OpenMode = "reuse" | "newTab";

/** 此电脑虚拟根的缓存键：真实路径不可能包含它，不会冲突 */
const COMPUTER_KEY = "::{computer}";

// 目录/文件图标用内联 SVG：不依赖字体图标，缺字时也不会显示成方块。
// 目录为实心、文件为描边，配合 CSS 颜色区分，扫一眼就能分清类型。
const FOLDER_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.7 4.2A1.7 1.7 0 0 1 3.4 2.5h2.2c.45 0 .88.18 1.2.5l1 1h4.8a1.7 1.7 0 0 1 1.7 1.7v6.1a1.7 1.7 0 0 1-1.7 1.7H3.4a1.7 1.7 0 0 1-1.7-1.7V4.2Z" fill="currentColor"/></svg>';
const FILE_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.3 1.8h4.5l4.1 4.1v8.3H4.3V1.8Z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M8.8 1.9V6h4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';

export interface TreeEntryPlus extends TreeEntry {
  /** 此电脑视图的返回工作区行等特殊行的标记 */
  special?: string;
}

export interface TreeOptions {
  /** 打开文件时回调，由主界面决定复用哪个标签 */
  onOpenFile: (path: string, mode: OpenMode) => void;
  /** 右键节点时回调；空白处右键传 null，由主界面决定菜单内容 */
  onContextMenu: (entry: TreeEntry | null, event: MouseEvent) => void;
  /** 双击目录时回调，把该目录提升为工作区根 */
  onSetRoot: (path: string) => void;
  /** 视图状态变化（此电脑切换、换根）后回调，主界面用来同步侧栏显隐与面包屑 */
  onViewChanged?: () => void;
  /** 根目录或展开状态变化时通知主界面保存会话 */
  onStateChange: () => void;
  onError: (message: string) => void;
}

/**
 * 目录树：只负责渲染与懒加载，标签切换、脏文件确认都交给主界面。
 * 展开集合与根目录暴露给主界面，用于写入会话。
 */
export class FileTree {
  private host: HTMLElement;
  private options: TreeOptions;
  private root: string | null = null;
  private rootName = "";
  private expanded = new Set<string>();
  private loading = new Set<string>();
  private cache = new Map<string, TreeEntry[]>();
  private activePath = "";
  /** 键盘当前所在行；每次渲染后按路径重新定位 */
  private focusPath = "";
  /** Ctrl/Shift 多选的路径集合；普通单击即清空 */
  private selection = new Set<string>();
  /** Shift 范围选择的起点 */
  private selectionAnchor: string | null = null;
  /** 此电脑虚拟根视图：根层显示盘符列表，可展开浏览整个磁盘 */
  private computerMode = false;
  /** 当前显示顺序（含层级），键盘上下移动只在这份列表里走 */
  private visibleRows: Array<{ entry: TreeEntry; depth: number }> = [];
  private rowByPath = new Map<string, HTMLElement>();
  private focusedRow: HTMLElement | null = null;

  constructor(host: HTMLElement, options: TreeOptions) {
    this.host = host;
    this.options = options;

    // 空白区域右键：菜单作用于当前根目录
    this.host.addEventListener("contextmenu", (event) => {
      if ((event.target as HTMLElement).closest(".tree-row")) return;
      event.preventDefault();
      this.clearSelection();
      this.options.onContextMenu(null, event);
    });

    // 宿主本身 tabindex=0，焦点在树里时接管方向键，鼠标点击会自动聚焦
    this.host.addEventListener("keydown", (event) => this.handleKeydown(event));

    // Git 状态是异步读来的：读完只重刷颜色，不重建行，避免折叠状态与滚动位置被打断
    window.addEventListener(GIT_STATUS_CHANGED, () => this.paintGitStatus());
  }

  get currentRoot(): string | null {
    // 此电脑视图没有工作区根：外部按「无工作区」处理，菜单、git、搜索都安全跳过
    return this.computerMode ? null : this.root;
  }

  /** 是否处于此电脑虚拟根视图 */
  get isComputerMode(): boolean {
    return this.computerMode;
  }

  /** 进入此电脑视图：盘符列表，可展开浏览；原工作区根保留用于返回 */
  showComputer(): void {
    this.computerMode = true;
    this.selection.clear();
    this.selectionAnchor = null;
    void this.loadDir(COMPUTER_KEY).then(() => this.render());
    this.options.onViewChanged?.();
  }

  /** 回到原来的工作区根（没有工作区时不会出现这个入口） */
  exitComputer(): void {
    this.computerMode = false;
    this.render();
    this.options.onViewChanged?.();
  }

  get currentRootName(): string {
    return this.rootName;
  }

  get expandedDirs(): string[] {
    return Array.from(this.expanded);
  }

  /** 当前多选的路径（含目录）；没有多选时为空数组 */
  getSelection(): string[] {
    return Array.from(this.selection);
  }

  private clearSelection(): void {
    if (this.selection.size === 0) return;
    this.selection.clear();
    this.selectionAnchor = null;
    this.applySelectionClass();
  }

  private applySelectionClass(): void {
    for (const [path, row] of this.rowByPath) {
      row.classList.toggle("selected", this.selection.has(path));
    }
  }

  /** Ctrl+点击：切换一行的选中状态 */
  private toggleSelection(path: string): void {
    if (this.selection.has(path)) {
      this.selection.delete(path);
    } else {
      this.selection.add(path);
    }
    this.selectionAnchor = path;
    this.applySelectionClass();
  }

  /** Shift+点击：从锚点行到当前行（按可见顺序）范围选中 */
  private selectRange(fromPath: string, toPath: string): void {
    const from = this.visibleRows.findIndex((item) => item.entry.path === fromPath);
    const to = this.visibleRows.findIndex((item) => item.entry.path === toPath);
    if (from < 0 || to < 0) {
      this.toggleSelection(toPath);
      return;
    }
    const [start, end] = from <= to ? [from, to] : [to, from];
    for (let index = start; index <= end; index += 1) {
      this.selection.add(this.visibleRows[index].entry.path);
    }
    this.applySelectionClass();
  }

  /** 打开文件夹；silent 用于会话恢复，目录已不存在时不弹窗打扰用户 */
  async setRoot(path: string, silent = false): Promise<boolean> {
    // 任何外部打开目录的动作都会退出此电脑视图
    this.computerMode = false;
    try {
      const info = await invoke<RootInfo>("set_root", { path });
      this.root = info.path;
      this.rootName = info.name;
      this.expanded.clear();
      this.cache.clear();
      this.activePath = "";
      this.focusPath = "";
      // 换根后旧路径全部失效，多选一并清掉
      this.selection.clear();
      this.selectionAnchor = null;
      await this.loadDir(info.path);
      this.render();
      this.options.onViewChanged?.();
      this.options.onStateChange();
      loadGitStatus(info.path);
      return true;
    } catch (error) {
      if (!silent) this.options.onError(`无法打开文件夹：\n${path}\n\n${error}`);
      return false;
    }
  }

  /** 恢复上次会话里展开过的目录，并发的读目录后只渲染一次 */
  async restoreExpanded(paths: string[]): Promise<void> {
    if (!this.root || paths.length === 0) return;
    const rootPrefix = normalizePath(this.root);
    for (const path of paths) {
      // 根目录在会话之间可能被移动，只恢复仍在当前根目录内的路径
      if (normalizePath(path).startsWith(rootPrefix)) this.expanded.add(path);
    }
    // 目录之间互不依赖，并发加载后再统一渲染，避免启动时逐个目录串行等待
    await Promise.all(Array.from(this.expanded).map((dir) => this.loadDir(dir)));
    this.render();
  }

  /** 重新读取根目录与已展开目录，用于外部新增/删除文件后手动刷新 */
  async refresh(): Promise<void> {
    if (this.computerMode) {
      // 此电脑视图：重取盘符列表与已展开盘符的内容
      this.cache.clear();
      await Promise.all([COMPUTER_KEY, ...this.expanded].map((dir) => this.loadDir(dir)));
      this.render();
      return;
    }
    const root = this.root;
    if (!root) return;
    this.cache.clear();
    // 已展开目录可能已在外部被删除，只刷新仍存在的，避免逐个弹错误框
    const dirs = [root, ...this.expanded];
    const alive = await Promise.all(
      dirs.map(async (dir) => {
        const exists = await invoke<boolean>("path_exists", { path: dir }).catch(() => false);
        return exists ? dir : null;
      }),
    );
    this.expanded = new Set(
      alive.filter((dir): dir is string => dir !== null && dir !== root),
    );
    await Promise.all(alive.filter((dir): dir is string => dir !== null).map((dir) => this.loadDir(dir)));
    this.render();
    loadGitStatus(root);
  }

  /** 刷新指定目录：重读该层子项；文件树目录行、面包屑、快速访问的右键「刷新」都走这里 */
  async refreshDir(path: string): Promise<void> {
    this.cache.delete(path);
    await this.loadDir(path);
    this.render();
    // 刷的是当前工作区根时，顺带重读 git 状态让名字着色保持准确
    if (this.root && normalizePath(path) === normalizePath(this.root)) loadGitStatus(path);
  }

  /** 高亮当前文件并自动展开它的父目录 */
  markActive(path: string): void {
    this.activePath = path;
    void this.reveal(path);
  }

  /** 把当前文件连同所在目录滚进可视区；侧栏重新展开时也复用 */
  scrollToActive(): void {
    if (!this.activePath) return;
    const row = this.findRow(this.activePath);
    if (!row) return;
    // 先让所在目录可见，再把文件行带进视口，切回标签时能看到完整层级
    this.findRow(parentOf(this.activePath))?.scrollIntoView({ block: "nearest" });
    row.scrollIntoView({ block: "nearest" });
  }

  /** 行路径与标签路径可能分隔符风格不同，找不到时按归一化比较兜底 */
  private findRow(path: string): HTMLElement | null {
    const direct = this.rowByPath.get(path);
    if (direct) return direct;
    const key = normalizePath(path);
    for (const [rowPath, row] of this.rowByPath) {
      if (normalizePath(rowPath) === key) return row;
    }
    return null;
  }

  /** 搜索起点：当前文件所在目录；没有打开文件时退回工作区根 */
  get searchBase(): string | null {
    if (!this.root) return null;
    if (this.activePath) {
      const cut = Math.max(
        this.activePath.lastIndexOf("/"),
        this.activePath.lastIndexOf("\\"),
      );
      if (cut > 0) return this.activePath.slice(0, cut);
    }
    return this.root;
  }

  private async loadDir(path: string): Promise<TreeEntry[]> {
    const cached = this.cache.get(path);
    if (cached) return cached;
    if (this.loading.has(path)) return [];

    this.loading.add(path);
    try {
      // 此电脑视图：根层是盘符列表，子目录浏览不受工作区根限制
      let entries: TreeEntry[];
      if (path === COMPUTER_KEY) {
        const drives = await invoke<{ path: string; name: string }[]>("list_drives");
        entries = drives.map((drive) => ({
          path: drive.path,
          name: drive.name,
          isDir: true,
          size: 0,
          modified: 0,
          drive: true,
        }));
      } else {
        entries = await invoke<TreeEntry[]>(
          this.computerMode ? "read_dir_global" : "read_tree",
          { path },
        );
      }
      this.cache.set(path, entries);
      return entries;
    } catch (error) {
      this.cache.set(path, []);
      this.options.onError(`读取目录失败：\n${path}\n\n${error}`);
      return [];
    } finally {
      this.loading.delete(path);
    }
  }

  private async toggleDir(path: string): Promise<void> {
    if (this.expanded.has(path)) {
      this.expanded.delete(path);
    } else {
      this.expanded.add(path);
      await this.loadDir(path);
    }
    this.render();
    this.options.onStateChange();
  }

  private async reveal(path: string): Promise<void> {
    const root = this.root;
    if (!root) return;
    const rootTrim = root.replace(/\/+$/, "");
    if (!path.startsWith(rootTrim)) return;

    const segments = path.slice(rootTrim.length).replace(/^\/+/, "").split("/");
    if (segments.length <= 1) {
      this.render();
      this.scrollToActive();
      return;
    }

    let current = rootTrim;
    let changed = false;
    for (const segment of segments.slice(0, -1)) {
      current = `${current}/${segment}`;
      if (!this.expanded.has(current)) {
        this.expanded.add(current);
        changed = true;
      }
      await this.loadDir(current);
    }
    this.render();
    this.scrollToActive();
    // 展开状态没变化时不必再写一次会话，避免每次切标签都触发保存
    if (changed) this.options.onStateChange();
  }

  /** 展开全部（限制层级与目录数，避免在超大目录里长时间扫描） */
  async expandAll(maxDepth = 3, maxDirs = 200): Promise<void> {
    const root = this.root;
    if (!root) return;
    const queue: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }];
    let loaded = 0;
    while (queue.length > 0 && loaded < maxDirs) {
      const item = queue.shift() as { path: string; depth: number };
      const entries = await this.loadDir(item.path);
      loaded += 1;
      // 达到层数上限就不再往下走，只保留已读到的这一层
      if (item.depth >= maxDepth) continue;
      for (const entry of entries) {
        if (!entry.isDir) continue;
        this.expanded.add(entry.path);
        queue.push({ path: entry.path, depth: item.depth + 1 });
      }
    }
    this.render();
    this.options.onStateChange();
  }

  /** 折叠全部：只保留根目录这一层 */
  collapseAll(): void {
    if (this.expanded.size === 0) return;
    this.expanded.clear();
    this.render();
    this.options.onStateChange();
  }

  /** 键盘位置与高亮；不在可见列表里的行（被折叠）不会显示出来 */
  private setFocus(path: string): void {
    this.focusPath = path;
    this.applyFocusClass();
    this.rowByPath.get(path)?.scrollIntoView({ block: "nearest" });
  }

  private applyFocusClass(): void {
    this.focusedRow?.classList.remove("focused");
    this.focusedRow = this.rowByPath.get(this.focusPath) ?? null;
    this.focusedRow?.classList.add("focused");
  }

  private moveFocusTo(index: number): void {
    if (this.visibleRows.length === 0) return;
    const clamped = Math.max(0, Math.min(this.visibleRows.length - 1, index));
    this.setFocus(this.visibleRows[clamped].entry.path);
  }

  /** 方向键在可见行里移动，Enter 打开文件或展开目录 */
  private handleKeydown(event: KeyboardEvent): void {
    if (this.visibleRows.length === 0) return;
    const index = this.visibleRows.findIndex((item) => item.entry.path === this.focusPath);
    const current = index >= 0 ? this.visibleRows[index] : null;

    switch (event.key) {
      case "ArrowDown":
        this.moveFocusTo(index < 0 ? 0 : index + 1);
        break;
      case "ArrowUp":
        this.moveFocusTo(index < 0 ? 0 : index - 1);
        break;
      case "Home":
        this.moveFocusTo(0);
        break;
      case "End":
        this.moveFocusTo(this.visibleRows.length - 1);
        break;
      case "ArrowRight":
        if (!current?.entry.isDir) return;
        if (!this.expanded.has(current.entry.path)) {
          void this.toggleDir(current.entry.path);
        } else {
          // 已展开：进入第一个子项
          this.moveFocusTo(index + 1);
        }
        break;
      case "ArrowLeft": {
        if (!current) return;
        if (current.entry.isDir && this.expanded.has(current.entry.path)) {
          void this.toggleDir(current.entry.path);
          break;
        }
        // 折叠的目录或文件行：回到父目录所在行
        const parent = parentOf(current.entry.path);
        const parentIndex = this.visibleRows.findIndex((item) => item.entry.path === parent);
        if (parentIndex >= 0) this.moveFocusTo(parentIndex);
        break;
      }
      case "Enter":
        if (!current) return;
        if (current.entry.isDir) void this.toggleDir(current.entry.path);
        else this.options.onOpenFile(current.entry.path, "reuse");
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  /** 状态刷新后只重刷名字颜色：重建 DOM 会打断滚动位置与键盘焦点 */
  private paintGitStatus(): void {
    if (!this.root) return;
    for (const [path, row] of this.rowByPath) {
      const name = row.querySelector<HTMLElement>(".tree-name");
      if (!name) continue;
      const tint = row.classList.contains("dir") ? dirStatusColor(path) : fileStatusColor(path);
      // 恢复成空串而不是删掉 span，保持与默认样式一致
      name.style.color = tint;
    }
  }

  private render(): void {
    // 行会被整批替换，先收起悬停提示，否则它停在旧行位置不再消失
    hideHoverInfo();
    this.visibleRows = [];
    this.rowByPath.clear();
    this.focusedRow = null;
    if (this.computerMode) {
      this.renderComputer();
      return;
    }
    if (!this.root) {
      this.host.replaceChildren();
      return;
    }
    const fragment = document.createDocumentFragment();
    this.appendChildren(fragment, this.root, 0);
    this.host.replaceChildren(fragment);
    this.applyFocusClass();
  }

  /** 此电脑视图：顶部返回行 + 盘符列表（可展开浏览整个磁盘） */
  private renderComputer(): void {
    const fragment = document.createDocumentFragment();
    // 原来有工作区时给一个返回入口；盘符行仍记录进 visibleRows，键盘导航可用
    if (this.root) {
      const back = document.createElement("div");
      back.className = "tree-row tree-computer-back";
      back.textContent = "← 返回工作区";
      back.title = this.root;
      back.addEventListener("click", () => this.exitComputer());
      fragment.appendChild(back);
    }
    const drives = this.cache.get(COMPUTER_KEY) ?? [];
    for (const drive of drives) {
      fragment.appendChild(this.buildRow(drive, 0));
      if (this.expanded.has(drive.path)) {
        this.appendChildren(fragment, drive.path, 1);
      }
    }
    this.host.replaceChildren(fragment);
    this.applyFocusClass();
  }

  private appendChildren(container: Node, dirPath: string, depth: number): void {
    const entries = this.cache.get(dirPath);
    if (!entries) return;
    for (const entry of entries) {
      container.appendChild(this.buildRow(entry, depth));
      if (entry.isDir && this.expanded.has(entry.path)) {
        this.appendChildren(container, entry.path, depth + 1);
      }
    }
  }

  private buildRow(entry: TreeEntry, depth: number): HTMLElement {
    const row = document.createElement("div");
    row.className = "tree-row";
    row.style.paddingLeft = `${6 + depth * 12}px`;
    // 盘符/挂载卷行没有大小与时间信息，不挂悬停提示
    if (!entry.drive) attachHoverInfo(row, entry);
    if (entry.isDir) row.classList.add("dir");
    if (this.selection.has(entry.path)) row.classList.add("selected");
    if (!entry.isDir && normalizePath(entry.path) === normalizePath(this.activePath)) {
      row.classList.add("active");
    }
    // 记录显示顺序与 DOM 映射，键盘导航与高亮都依赖这两份数据
    this.visibleRows.push({ entry, depth });
    this.rowByPath.set(entry.path, row);

    const twisty = document.createElement("span");
    twisty.className = "tree-twisty";
    // 目录用三角提示展开状态，文件位留空以保持列对齐
    if (entry.isDir) twisty.textContent = this.expanded.has(entry.path) ? "▾" : "▸";
    row.appendChild(twisty);

    // 图标区分类型：目录暖色实心文件夹，文件灰色描边文档
    const icon = document.createElement("span");
    icon.className = `tree-icon ${entry.isDir ? "dir" : "file"}`;
    icon.innerHTML = entry.isDir ? FOLDER_ICON : FILE_ICON;
    row.appendChild(icon);

    const name = document.createElement("span");
    name.className = "tree-name";
    name.textContent = entry.name;
    // Git 有改动时名字直接上色，与 IDEA 的改动文件着色一致
    name.style.color = entry.isDir ? dirStatusColor(entry.path) : fileStatusColor(entry.path);
    row.appendChild(name);

    // 右键交给主界面弹自定义菜单，屏蔽 WebView 默认菜单。
    // 右键的行不在多选集合里时清掉多选：此时菜单应只作用于这一行
    row.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!this.selection.has(entry.path)) this.clearSelection();
      this.options.onContextMenu(entry, event);
    });

    if (entry.isDir) {
      row.addEventListener("click", (event) => {
        this.setFocus(entry.path);
        // Ctrl/Shift 是多选操作，不折叠目录
        if (event.ctrlKey || event.metaKey) {
          this.toggleSelection(entry.path);
          return;
        }
        if (event.shiftKey) {
          this.selectRange(this.selectionAnchor ?? this.focusPath, entry.path);
          return;
        }
        this.clearSelection();
        void this.toggleDir(entry.path);
      });
      // 双击目录把它提升为工作区根，方便在上层/下层目录之间跳转
      row.addEventListener("dblclick", () => this.options.onSetRoot(entry.path));
      return row;
    }

    // 单击只挪焦点，不打开文件：避免浏览时误触把当前标签覆盖掉。
    // 打开或切换文件统一用双击。Ctrl/Shift 支持多选，供 Git 批量提交等场景用
    row.addEventListener("click", (event) => {
      this.setFocus(entry.path);
      if (event.ctrlKey || event.metaKey) {
        this.toggleSelection(entry.path);
        return;
      }
      if (event.shiftKey) {
        this.selectRange(this.selectionAnchor ?? this.focusPath, entry.path);
        return;
      }
      this.clearSelection();
    });
    row.addEventListener("dblclick", () => {
      this.options.onOpenFile(entry.path, "reuse");
    });
    return row;
  }
}

/** 取出父目录；保留原路径的分隔符风格，与树里存的路径字符串保持一致 */
function parentOf(path: string): string {
  const match = /[\\/][^\\/]+$/.exec(path);
  if (!match) return path;
  const parent = path.slice(0, match.index);
  return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent;
}
