//! Git 对比标签页：作为独立标签打开，占据编辑器位置（与 Markdown 预览、
//! 二进制预览同级）。两侧文本在打开时就已确定，这里只做只读的行级差异渲染。
//! 差异算法与文本对比插件共用 src/diff-engine.ts。

import { app } from "../app/app-context";
import { buildDiffRows, MAX_RENDER_ROWS, type DiffKind, type DiffRow } from "./diff-engine";
import { resetDiffFind } from "./diff-find";
import { showTransientStatus } from "../ui/statusbar";
import type { GitDiff, Tab } from "../core/tab-model";
import { createTab } from "../tabs/tabs";

const editorHost = document.getElementById("editor-host") as HTMLDivElement;
const diffWrap = document.getElementById("diff-wrap") as HTMLDivElement;
const diffHead = document.getElementById("diff-head") as HTMLDivElement;
const diffHost = document.getElementById("diff-host") as HTMLDivElement;

/** 连续相同行超过这个数量就折叠，避免大段未改动内容把改动挤出视野 */
const FOLD_THRESHOLD = 8;

/** 当前渲染里的改动行节点；上一处/下一处在这份列表里循环跳转 */
let changeNodes: HTMLElement[] = [];
let currentChange = -1;

let renderTabs: (() => void) | null = null;
let activateTab: ((id: string) => Promise<void>) | null = null;

/** 依赖在 main.ts 里注入，避免与标签调度模块互相 import */
export function initDiffTab(deps: {
  renderTabs(): void;
  activate(id: string): Promise<void>;
}): void {
  renderTabs = deps.renderTabs;
  activateTab = deps.activate;
}

/** 离开对比标签时收起面板；编辑器/预览的显隐由各自模块恢复 */
export function hideDiff(): void {
  diffWrap.hidden = true;
}

/** 打开（或复用）一个对比标签，同一 key 只保留一个 */
export async function openGitDiff(path: string, diff: GitDiff): Promise<void> {
  const existing = app.store.tabs.find((tab) => tab.diff?.key === diff.key);
  if (existing) {
    // 文件可能又改过：用新快照替换旧内容，再切过去触发重渲染
    existing.diff = diff;
    existing.title = diff.title;
    renderTabs?.();
    await activateTab?.(existing.id);
    return;
  }
  const tab = createTab({
    title: diff.title,
    path,
    diff,
    loaded: true,
    encoding: "—",
    savedText: "",
  });
  app.store.add(tab);
  renderTabs?.();
  await activateTab?.(tab.id);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export { el };

/** 差异行背景：修改/删除在左栏，修改/新增在右栏 */
function kindClass(kind: DiffKind, side: "left" | "right"): string {
  if (kind === "equal") return "";
  if (kind === "mod") return side === "left" ? "diff-del" : "diff-add";
  if (kind === "del") return side === "left" ? "diff-del" : "";
  return side === "right" ? "diff-add" : "";
}

interface DiffStats {
  added: number;
  deleted: number;
  changes: number;
}

function countStats(rows: DiffRow[]): DiffStats {
  let added = 0;
  let deleted = 0;
  let changes = 0;
  for (const row of rows) {
    if (row.kind === "add") {
      added += 1;
      changes += 1;
    } else if (row.kind === "del") {
      deleted += 1;
      changes += 1;
    } else if (row.kind === "mod") {
      added += 1;
      deleted += 1;
      changes += 1;
    }
  }
  return { added, deleted, changes };
}

function renderHead(diff: GitDiff, stats: DiffStats): void {
  const leftLabel = diff.leftText === null ? `${diff.leftLabel}（不存在）` : diff.leftLabel;
  const rightLabel = diff.rightText === null ? `${diff.rightLabel}（不存在）` : diff.rightLabel;

  const toolbar = el("div", "diff-toolbar");
  const statsBox = el("div", "diff-stats");
  statsBox.append(
    el("span", "diff-stat-add", `+${stats.added}`),
    el("span", "diff-stat-del", `−${stats.deleted}`),
    el("span", "diff-stat-count", `${stats.changes} 处改动`),
  );

  const navBox = el("div", "diff-navs");
  const prev = el("button", "diff-nav", "上一处");
  const next = el("button", "diff-nav", "下一处");
  prev.type = "button";
  next.type = "button";
  prev.disabled = stats.changes === 0;
  next.disabled = stats.changes === 0;
  prev.title = "Alt+↑";
  next.title = "Alt+↓";
  prev.addEventListener("click", () => jumpChange(-1));
  next.addEventListener("click", () => jumpChange(1));
  navBox.append(prev, next);

  toolbar.append(statsBox, navBox);

  const head = el("div", "diff-row diff-head-row");
  head.append(
    el("div", "diff-text diff-head-left", leftLabel),
    el("div", "diff-no", ""),
    el("div", "diff-no", ""),
    el("div", "diff-text diff-head-right", rightLabel),
  );
  diffHead.replaceChildren(toolbar, head);
}

/** 渲染对比结果；所有行共用一个滚动容器，左右天然对齐 */
export function renderDiffTab(tab: Tab): void {
  const diff = tab.diff;
  if (!diff) return;
  // 旧的命中高亮随 DOM 重建一起作废，先把查找弹框的状态清掉
  resetDiffFind();
  editorHost.hidden = true;
  diffWrap.hidden = false;

  const rows = buildDiffRows(diff.leftText ?? "", diff.rightText ?? "");
  const stats = countStats(rows);
  renderHead(diff, stats);

  diffHost.replaceChildren();
  changeNodes = [];
  currentChange = -1;
  if (!rows.length) {
    diffHost.append(el("div", "diff-empty", "两侧均为空"));
    return;
  }
  // 内容一致时不渲染整页相同行，直接给结论（与 IDEA 的空差异状态一致）
  if (stats.changes === 0) {
    diffHost.append(el("div", "diff-empty", "两侧内容一致"));
    return;
  }

  const limit = Math.min(rows.length, MAX_RENDER_ROWS);
  const visible = rows.slice(0, limit);
  const grid = el("div", "diff-grid");
  for (const block of buildBlocks(visible)) {
    if (block.kind === "rows") {
      appendRows(grid, visible, block.start, block.end, changeNodes);
    } else {
      appendFold(grid, visible, block.start, block.end);
    }
  }
  diffHost.append(grid);
  if (rows.length > limit) {
    diffHost.append(el("div", "diff-empty", `内容过大，仅显示前 ${limit} 行`));
  }
  diffHost.scrollTop = 0;
}

export interface DiffPreviewView {
  element: HTMLElement;
  added: number;
  deleted: number;
  changes: number;
}

/** 弹窗内嵌的只读 diff：与对比标签共用行渲染，但不参与上一处/下一处导航 */
export function createDiffPreview(leftText: string, rightText: string): DiffPreviewView {
  const rows = buildDiffRows(leftText, rightText);
  const stats = countStats(rows);
  const wrap = el("div", "diff-preview");
  if (!rows.length) {
    wrap.append(el("div", "diff-empty", "两侧均为空"));
    return { element: wrap, ...stats };
  }
  if (stats.changes === 0) {
    wrap.append(el("div", "diff-empty", "两侧内容一致"));
    return { element: wrap, ...stats };
  }

  const limit = Math.min(rows.length, MAX_RENDER_ROWS);
  const visible = rows.slice(0, limit);
  const grid = el("div", "diff-grid");
  for (const block of buildBlocks(visible)) {
    if (block.kind === "rows") {
      appendRows(grid, visible, block.start, block.end, []);
    } else {
      appendFold(grid, visible, block.start, block.end);
    }
  }
  wrap.append(grid);
  if (rows.length > limit) {
    wrap.append(el("div", "diff-empty", `内容过大，仅显示前 ${limit} 行`));
  }
  return { element: wrap, ...stats };
}

type Block =
  /** 原样渲染的行区间 [start, end) */
  | { kind: "rows"; start: number; end: number }
  /** 整段未改动、默认折叠的行区间 */
  | { kind: "fold"; start: number; end: number };

function buildBlocks(rows: DiffRow[]): Block[] {
  const blocks: Block[] = [];
  let index = 0;
  while (index < rows.length) {
    if (rows[index].kind !== "equal") {
      blocks.push({ kind: "rows", start: index, end: index + 1 });
      index += 1;
      continue;
    }
    let end = index;
    while (end < rows.length && rows[end].kind === "equal") end += 1;
    if (end - index >= FOLD_THRESHOLD) {
      blocks.push({ kind: "fold", start: index, end });
    } else {
      blocks.push({ kind: "rows", start: index, end });
    }
    index = end;
  }
  return blocks;
}

function appendRows(
  grid: HTMLElement,
  rows: DiffRow[],
  start: number,
  end: number,
  collect: HTMLElement[],
): void {
  for (let index = start; index < end; index += 1) {
    const node = rowNode(rows[index]);
    if (rows[index].kind !== "equal") collect.push(node);
    grid.append(node);
  }
}

/** 折叠块：按钮原地展开 / 收起下方实际行，不参与改动行导航 */
function appendFold(grid: HTMLElement, rows: DiffRow[], start: number, end: number): void {
  const count = end - start;
  let expanded = false;
  const nodes: HTMLElement[] = [];
  const button = el("div", "diff-fold");
  const sync = () => {
    button.textContent = expanded
      ? `⋯ ${count} 行未改动（点击折叠）`
      : `⋯ ${count} 行未改动（点击展开）`;
  };
  button.addEventListener("click", () => {
    expanded = !expanded;
    if (expanded) {
      const fragment = document.createDocumentFragment();
      for (let index = start; index < end; index += 1) {
        const node = rowNode(rows[index]);
        nodes.push(node);
        fragment.append(node);
      }
      button.after(fragment);
    } else {
      for (const node of nodes) node.remove();
      nodes.length = 0;
    }
    sync();
  });
  sync();
  grid.append(button);
}

/** 单行的四列 DOM；修改行顺带做词级高亮 */
function rowNode(row: DiffRow): HTMLElement {
  const leftCell = el("div", `diff-text diff-left ${kindClass(row.kind, "left")}`);
  const rightCell = el("div", `diff-text diff-right ${kindClass(row.kind, "right")}`);
  const words = row.kind === "mod" ? wordDiff(row.leftText ?? "", row.rightText ?? "") : null;
  fillText(leftCell, row.leftText ?? "", words?.left);
  fillText(rightCell, row.rightText ?? "", words?.right);

  const node = el("div", `diff-row diff-${row.kind}`);
  node.append(
    leftCell,
    el("div", "diff-no", row.leftNo === null ? "" : String(row.leftNo)),
    el("div", "diff-no", row.rightNo === null ? "" : String(row.rightNo)),
    rightCell,
  );
  return node;
}

type WordParts = [string, string, string];

/** 行内差异：公共前后缀之外的中段才算改动，避免整行都标红/标绿 */
function wordDiff(left: string, right: string): { left: WordParts; right: WordParts } | null {
  const max = Math.min(left.length, right.length);
  let prefix = 0;
  while (prefix < max && left[prefix] === right[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < max - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  // 两侧内容一致（理论上不会出现在修改行）时无需高亮
  if (prefix === left.length && prefix === right.length) return null;
  return {
    left: [
      left.slice(0, prefix),
      left.slice(prefix, left.length - suffix),
      left.slice(left.length - suffix),
    ],
    right: [
      right.slice(0, prefix),
      right.slice(prefix, right.length - suffix),
      right.slice(right.length - suffix),
    ],
  };
}

function fillText(cell: HTMLElement, text: string, words?: WordParts): void {
  if (!words) {
    cell.textContent = text;
    return;
  }
  const [head, middle, tail] = words;
  cell.append(document.createTextNode(head));
  if (middle) {
    const mark = el("span", "diff-word");
    mark.textContent = middle;
    cell.append(mark);
  }
  cell.append(document.createTextNode(tail));
}

/** 跳到上/下一处改动并居中；首次调用从头/尾开始，循环滚动 */
function jumpChange(delta: number): void {
  if (changeNodes.length === 0) return;
  const next =
    currentChange < 0
      ? delta > 0
        ? 0
        : changeNodes.length - 1
      : (currentChange + delta + changeNodes.length) % changeNodes.length;
  changeNodes[currentChange]?.classList.remove("diff-current");
  currentChange = next;
  const node = changeNodes[next];
  node.classList.add("diff-current");
  node.scrollIntoView({ block: "center" });
  showTransientStatus(`第 ${next + 1} / ${changeNodes.length} 处改动`);
}

// Alt+↑/↓ 在对比页里跳改动；其它快捷键体系只用 Ctrl 组合，不会冲突
window.addEventListener("keydown", (event) => {
  if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
  const tab = app.store.active;
  if (!tab?.diff || diffWrap.hidden) return;
  // 焦点在侧栏（文件树）或终端时不抢占按键；隐藏编辑器里的光标仍算在对比页
  const target = event.target as HTMLElement | null;
  if (target) {
    if (!target.closest("#main")) return;
    if (target.closest("input, textarea, .xterm")) return;
  }
  event.preventDefault();
  jumpChange(event.key === "ArrowDown" ? 1 : -1);
});
