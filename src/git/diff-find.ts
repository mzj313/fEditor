//! Git 对比视图的查找弹框。
//!
//! 对比页是纯 DOM 行渲染（没有 CodeMirror 编辑器），编辑器的查找弹框
//! 绑定的是隐藏编辑器，搜到的是上一个文本文件的旧内容，在这里永远
//! 「无匹配」。这个小弹框直接在已渲染的 diff 行里匹配文本：命中词加
//! 高亮标记、上一个/下一个循环滚动定位。对比视图只读，因此没有替换。

import { el } from "./diff-tab";
import { makeDialogMovable } from "../ui/dialogs";

const diffHost = document.getElementById("diff-host") as HTMLDivElement;

/** 一次搜索留下的痕迹：命中行、当前定位、被改写过的单元格及原始内容 */
interface DiffFindState {
  hits: HTMLElement[];
  current: number;
  marked: Array<{ cell: HTMLElement; original: Node[] }>;
}

let backdrop: HTMLDivElement | null = null;
let input: HTMLInputElement | null = null;
let countLabel: HTMLSpanElement | null = null;
let prevButton: HTMLButtonElement | null = null;
let nextButton: HTMLButtonElement | null = null;
let state: DiffFindState | null = null;

/** 打开（或复用）对比查找弹框 */
export function openDiffFind(): void {
  ensureDialog();
  backdrop!.hidden = false;
  input!.focus();
  input!.select();
}

/** 对比页重渲染后旧的命中行节点全部失效：清掉高亮，计数归零 */
export function resetDiffFind(): void {
  clearHighlights();
  if (countLabel) {
    countLabel.textContent = "—";
    countLabel.dataset.state = "empty";
  }
  for (const button of [prevButton, nextButton]) {
    if (button) button.disabled = true;
  }
}

function clearHighlights(): void {
  if (!state) return;
  // 恢复被拆分过的高亮单元格；行节点若已随重渲染丢弃，replaceChildren 也无害
  for (const { cell, original } of state.marked) {
    cell.replaceChildren(...original);
  }
  for (const row of state.hits) {
    row.classList.remove("diff-find-current");
  }
  state = null;
}

function closeDialog(): void {
  if (!backdrop) return;
  backdrop.hidden = true;
  clearHighlights();
}

function ensureDialog(): void {
  if (backdrop) return;

  backdrop = document.createElement("div");
  backdrop.className = "find-backdrop";
  backdrop.hidden = true;

  const card = document.createElement("div");
  card.className = "find-card";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", "在对比结果中查找");

  const title = el("div", "find-title", "在对比结果中查找");

  const row = document.createElement("label");
  row.className = "find-row";
  row.innerHTML = "<span>查找</span>";
  input = document.createElement("input");
  input.className = "find-input";
  input.placeholder = "输入关键字，命中词会高亮（折叠行需先展开）";
  input.spellcheck = false;
  row.appendChild(input);

  const options = document.createElement("div");
  options.className = "find-options";
  countLabel = document.createElement("span");
  countLabel.className = "find-count";
  countLabel.textContent = "—";
  options.appendChild(countLabel);

  const actions = document.createElement("div");
  actions.className = "find-actions";
  prevButton = actionButton(actions, "上一个", () => step(-1));
  nextButton = actionButton(actions, "下一个", () => step(1));
  const close = actionButton(actions, "关闭", closeDialog);
  close.classList.add("find-close");

  card.append(title, row, options, actions);
  backdrop.appendChild(card);
  document.body.appendChild(backdrop);
  // 与查找替换弹窗一致：标题栏可拖动
  makeDialogMovable(title, () => card);

  // 点遮罩关闭；点卡片内部不关
  backdrop.addEventListener("pointerdown", (event) => {
    if (event.target === backdrop) closeDialog();
  });

  input.addEventListener("input", () => runSearch());
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    }
  });
  card.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeDialog();
  });

  // 焦点可能不在弹窗里（比如点过 diff 内容区）：全局捕获兜底 Esc 关闭
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !backdrop || backdrop.hidden) return;
      event.preventDefault();
      event.stopPropagation();
      closeDialog();
    },
    true,
  );
}

function actionButton(
  parent: HTMLElement,
  label: string,
  onClick: () => void,
): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", onClick);
  parent.appendChild(button);
  return button;
}

/** 在已渲染的 diff 行里搜索：命中词高亮，行级命中用于计数与跳转 */
function runSearch(): void {
  clearHighlights();
  const keyword = input!.value.trim();
  if (!keyword) {
    countLabel!.textContent = "—";
    countLabel!.dataset.state = "empty";
    for (const button of [prevButton, nextButton]) button!.disabled = true;
    return;
  }

  const lower = keyword.toLowerCase();
  const hits: HTMLElement[] = [];
  const marked: Array<{ cell: HTMLElement; original: Node[] }> = [];
  for (const row of diffHost.querySelectorAll<HTMLElement>(".diff-row")) {
    let hit = false;
    for (const cell of row.querySelectorAll<HTMLElement>(".diff-text")) {
      if (!(cell.textContent ?? "").toLowerCase().includes(lower)) continue;
      hit = true;
      // 拆分前先留原始子节点，清除高亮时原样还原
      marked.push({ cell, original: Array.from(cell.childNodes) });
      markCell(cell, lower, keyword);
    }
    if (hit) hits.push(row);
  }

  state = { hits, current: -1, marked };

  countLabel!.dataset.state = hits.length ? "ok" : "empty";
  countLabel!.textContent = hits.length ? `共 ${hits.length} 行` : "无匹配";
  for (const button of [prevButton, nextButton]) button!.disabled = hits.length === 0;
  if (hits.length) step(1);
}

/** 把单元格文本节点按命中位置拆开，命中段包上高亮标记 */
function markCell(cell: HTMLElement, lower: string, keyword: string): void {
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);

  for (const node of nodes) {
    const text = node.textContent ?? "";
    let index = text.toLowerCase().indexOf(lower);
    if (index < 0) continue;

    const fragment = document.createDocumentFragment();
    let pos = 0;
    while (index >= 0) {
      if (index > pos) fragment.append(text.slice(pos, index));
      const mark = el("span", "diff-hit-word", text.slice(index, index + keyword.length));
      fragment.append(mark);
      pos = index + keyword.length;
      index = text.toLowerCase().indexOf(lower, pos);
    }
    if (pos < text.length) fragment.append(text.slice(pos));
    node.replaceWith(fragment);
  }
}

/** 上一个 / 下一个命中行，循环滚动并居中 */
function step(delta: 1 | -1): void {
  if (!state || !state.hits.length) return;
  const next =
    state.current < 0
      ? delta > 0
        ? 0
        : state.hits.length - 1
      : (state.current + delta + state.hits.length) % state.hits.length;
  if (state.current >= 0) {
    state.hits[state.current].classList.remove("diff-find-current");
  }
  state.current = next;
  const node = state.hits[next];
  node.classList.add("diff-find-current");
  node.scrollIntoView({ block: "center" });
  countLabel!.textContent = `${next + 1} / ${state.hits.length}`;
}
