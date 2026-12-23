//! 预览区查找弹框。
//!
//! Markdown 预览是渲染好的 DOM，编辑器查找框搜的是源码、搜不到渲染内容，
//! 之前 Ctrl+F 会先强制切回代码模式。这个弹框直接在 #preview-host 的
//! 文本节点里匹配：命中词高亮、上一个/下一个循环滚动定位。预览只读，
//! 因此没有替换。

import { makeDialogMovable } from "./dialogs";

const previewHost = document.getElementById("preview-host") as HTMLDivElement;

/** 一次搜索留下的痕迹：命中词、当前定位、被拆分过的文本节点及原始内容 */
interface PreviewFindState {
  hits: HTMLElement[];
  current: number;
  marked: Array<{ node: Text; original: Node[] }>;
}

let backdrop: HTMLDivElement | null = null;
let input: HTMLInputElement | null = null;
let countLabel: HTMLSpanElement | null = null;
let prevButton: HTMLButtonElement | null = null;
let nextButton: HTMLButtonElement | null = null;
let state: PreviewFindState | null = null;

/** 打开（或复用）预览查找弹框 */
export function openPreviewFind(): void {
  ensureDialog();
  backdrop!.hidden = false;
  input!.focus();
  input!.select();
}

/** 预览重渲染 / 离开预览后旧的命中节点全部作废：关弹框、清高亮 */
export function resetPreviewFind(): void {
  clearHighlights();
  if (backdrop) backdrop.hidden = true;
}

function clearHighlights(): void {
  if (!state) return;
  // 恢复被拆分过的文本节点；宿主节点若已随重渲染丢弃，replaceChildren 也无害
  for (const { node, original } of state.marked) {
    node.replaceWith(...original);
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
  card.setAttribute("aria-label", "在预览中查找");

  const title = document.createElement("div");
  title.className = "find-title";
  title.textContent = "在预览中查找";

  const row = document.createElement("label");
  row.className = "find-row";
  row.innerHTML = "<span>查找</span>";
  input = document.createElement("input");
  input.className = "find-input";
  input.placeholder = "输入关键字，命中词会高亮";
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

  // 焦点可能不在弹窗里（比如点过预览内容区）：全局捕获兜底 Esc 关闭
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

/** 在预览 DOM 的文本节点里搜索：每个命中段包上高亮标记 */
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
  const marked: Array<{ node: Text; original: Node[] }> = [];

  // 收集匹配的文本节点再统一改写：边遍历边替换会干扰遍历
  const walker = document.createTreeWalker(previewHost, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      // SVG 内部是独立命名空间，塞 HTML 标记不渲染，跳过
      if (parent.closest("svg")) return NodeFilter.FILTER_REJECT;
      if (!(node.textContent ?? "").toLowerCase().includes(lower)) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);

  for (const node of nodes) {
    const text = node.textContent ?? "";
    marked.push({ node, original: Array.from(node.parentNode?.childNodes ?? []) });
    const fragment = document.createDocumentFragment();
    let pos = 0;
    let index = text.toLowerCase().indexOf(lower);
    while (index >= 0) {
      if (index > pos) fragment.append(text.slice(pos, index));
      const mark = document.createElement("span");
      mark.className = "preview-hit-word";
      mark.textContent = text.slice(index, index + keyword.length);
      hits.push(mark);
      fragment.append(mark);
      pos = index + keyword.length;
      index = text.toLowerCase().indexOf(lower, pos);
    }
    if (pos < text.length) fragment.append(text.slice(pos));
    node.replaceWith(fragment);
  }

  state = { hits, current: -1, marked };

  countLabel!.dataset.state = hits.length ? "ok" : "empty";
  countLabel!.textContent = hits.length ? `${hits.length} 处` : "无匹配";
  for (const button of [prevButton, nextButton]) button!.disabled = hits.length === 0;
  if (hits.length) step(1);
}

/** 上一个 / 下一个命中词，循环滚动并居中 */
function step(delta: 1 | -1): void {
  if (!state || !state.hits.length) return;
  const next =
    state.current < 0
      ? delta > 0
        ? 0
        : state.hits.length - 1
      : (state.current + delta + state.hits.length) % state.hits.length;
  if (state.current >= 0) {
    state.hits[state.current].classList.remove("preview-hit-current");
  }
  state.current = next;
  const node = state.hits[next];
  node.classList.add("preview-hit-current");
  node.scrollIntoView({ block: "center", behavior: "instant" });
  countLabel!.textContent = `${next + 1} / ${state.hits.length}`;
}
