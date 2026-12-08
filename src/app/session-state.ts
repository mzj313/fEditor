import type { EditorController } from "../editor/editor";
import type { FileTree } from "../files/file-tree";
import { scheduleSessionSave, type SessionData } from "./session";
import { normalizePath } from "../core/format";
import type { Tab } from "../core/tab-model";
import { type TabStore } from "../tabs/tabs";

const recentLimit = 10;
let recent: string[] = [];
/** 快速访问固定的目录；数组顺序就是显示顺序 */
let pinned: string[] = [];
let pinnedCollapsed = false;
/** 资源管理器搜索区是否展开；收起时侧栏只显示 ⌕ 开关 */
let searchVisible = false;

/** 固定项变化时派发，侧栏据此重绘并按可见性显隐 */
export const QUICK_ACCESS_CHANGED = "quick-access-changed";

let store: TabStore | null = null;
let editor: EditorController | null = null;
let tree: FileTree | null = null;

/** 依赖在 main.ts 里创建完成后注入，避免模块间循环 import */
export function initSessionState(deps: {
  store: TabStore;
  editor: EditorController;
  tree: FileTree;
}): void {
  store = deps.store;
  editor = deps.editor;
  tree = deps.tree;
}

export function activeText(tab: Tab): string {
  if (!store || !editor) return tab.savedText;
  if (tab.id === store.activeId) return editor.state.doc.toString();
  return tab.state ? tab.state.doc.toString() : tab.savedText;
}

function captureActive(): void {
  if (!store || !editor) return;
  const tab = store.active;
  if (!tab) return;
  tab.state = editor.state;
  tab.scrollTop = editor.scrollTop;
}

export function buildSession(): SessionData {
  if (!store || !editor || !tree) {
    throw new Error("session-state 尚未初始化");
  }
  // 局部别名让闭包内也能通过空值收窄
  const storeRef = store;
  const editorRef = editor;
  const treeRef = tree;
  captureActive();
  const tabs = storeRef.tabs
    .filter((tab) => tab.path && !tab.diff)
    .map((tab) => ({
      id: tab.id,
      path: tab.path as string,
      title: tab.title,
      dirty: tab.dirty,
      encoding: tab.encoding,
      eol: tab.eol,
      hasBom: tab.hasBom,
      mtime: tab.mtime,
      cursor: tab.state ? tab.state.selection.main.head : tab.pendingCursor ?? 0,
      scrollTop: tab.id === storeRef.activeId ? editorRef.scrollTop : tab.scrollTop,
      previewScrollTop: tab.previewScrollTop,
      binary: tab.binary,
      canvas: tab.canvas,
    }));

  // 未命名草稿没有磁盘路径，内容只能随会话保存，否则重启后就会丢失
  const drafts = storeRef.tabs
    .filter((tab) => !tab.path && !tab.diff)
    .map((tab) => ({
      id: tab.id,
      title: tab.title,
      text: tab.state ? tab.state.doc.toString() : tab.savedText,
      cursor: tab.state ? tab.state.selection.main.head : tab.pendingCursor ?? 0,
      scrollTop: tab.id === storeRef.activeId ? editorRef.scrollTop : tab.scrollTop,
      canvas: tab.canvas,
    }));

  const activeVisible =
    tabs.some((tab) => tab.id === storeRef.activeId) ||
    drafts.some((tab) => tab.id === storeRef.activeId);
  return {
    version: 1,
    activeId: activeVisible ? storeRef.activeId : tabs[0]?.id ?? null,
    tabs,
    drafts,
    recent,
    updatedAt: Date.now(),
    root: treeRef.currentRoot,
    treeExpanded: treeRef.expandedDirs,
    pinned: [...pinned],
    pinnedCollapsed,
    searchVisible,
  };
}

/** 启动时恢复快速访问列表，不触发保存与重绘 */
export function setPinned(paths: string[]): void {
  const seen = new Set<string>();
  pinned = paths.filter((path) => {
    const key = normalizePath(path);
    if (!path || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function getPinned(): string[] {
  return pinned;
}

export function isPinned(path: string): boolean {
  const key = normalizePath(path);
  return pinned.some((item) => normalizePath(item) === key);
}

/** 固定项增删后统一落盘并通知侧栏重绘 */
function notifyPinned(): void {
  scheduleSessionSave(buildSession);
  window.dispatchEvent(new CustomEvent(QUICK_ACCESS_CHANGED));
}

export function addPinned(path: string): boolean {
  if (!path || isPinned(path)) return false;
  pinned.push(path);
  notifyPinned();
  return true;
}

/**
 * 拖拽排序：from 为原索引，insertAt 为插入到原数组的位置（0 ~ 长度），
 * 向下拖动时插入位要回退一位，否则会落到目标项后面
 */
export function movePinned(from: number, insertAt: number): void {
  if (from < 0 || from >= pinned.length) return;
  const pos = Math.max(0, Math.min(pinned.length, insertAt));
  // 放回原位或紧随原位都视为没动
  if (pos === from || pos === from + 1) return;
  const [item] = pinned.splice(from, 1);
  pinned.splice(from < pos ? pos - 1 : pos, 0, item);
  notifyPinned();
}

export function removePinned(path: string): boolean {
  const key = normalizePath(path);
  const next = pinned.filter((item) => normalizePath(item) !== key);
  if (next.length === pinned.length) return false;
  pinned = next;
  notifyPinned();
  return true;
}

export function isQuickAccessCollapsed(): boolean {
  return pinnedCollapsed;
}

/** 启动恢复用：只改内存，不触发会话写入 */
export function setQuickAccessCollapsed(collapsed: boolean): void {
  pinnedCollapsed = collapsed;
}

/** 用户点击折叠/展开：切换状态并落盘 */
export function toggleQuickAccessCollapsed(): boolean {
  pinnedCollapsed = !pinnedCollapsed;
  scheduleSessionSave(buildSession);
  return pinnedCollapsed;
}

export function isSearchVisible(): boolean {
  return searchVisible;
}

/** 启动恢复用：只改内存，不触发会话写入 */
export function setSearchVisible(visible: boolean): void {
  searchVisible = visible;
}

/** 用户点击 ⌕ 开关：切换状态并落盘 */
export function toggleSearchVisible(): boolean {
  searchVisible = !searchVisible;
  scheduleSessionSave(buildSession);
  return searchVisible;
}

export function addRecent(path: string): void {
  const normalized = normalizePath(path);
  recent = recent.filter((item) => normalizePath(item) !== normalized);
  recent.unshift(path);
  if (recent.length > recentLimit) recent.length = recentLimit;
}

/** 「最近」面板里删除单条记录（按展示顺序的索引） */
export function removeRecent(index: number): void {
  if (index >= 0 && index < recent.length) recent.splice(index, 1);
}

/** 清空全部最近记录 */
export function clearRecent(): void {
  recent = [];
}

/** 启动时从会话文件恢复最近文件列表 */
export function setRecent(paths: string[]): void {
  recent = paths;
}

/** 「最近」菜单点击时按索引取回路径（顺序与菜单项一致） */
export function getRecent(): string[] {
  return recent;
}
