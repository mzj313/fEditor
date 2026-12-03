//! 文本对比插件：挂载到插件宿主的内嵌面板里（非模态）。
//! 左右两栏各自可「选择文件」或直接粘贴文本；两侧都有内容后自动按行对比，
//! 面板本身就地显示带行号与整行底色的差异。双击任意一侧可切回文本域继续
//! 编辑，改完自动重算。结果用四列网格渲染：左文本 | 左行号 ‖ 右行号 | 右文本。

import type { PluginContext, ToolPlugin } from "../types";
import { buildDiffRows, MAX_RENDER_ROWS, type DiffKind } from "../../git/diff-engine";
import "./diff.css";

/** 输入停止多久后自动对比，太短会在打字中间就跳走 */
const AUTO_COMPARE_DELAY_MS = 400;

/* ---------------- 面板 UI ---------------- */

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

/** 差异行背景：修改/删除在左栏，修改/新增在右栏 */
function kindClass(kind: DiffKind, side: "left" | "right"): string {
  if (kind === "equal") return "";
  if (kind === "mod") return side === "left" ? "plugin-diff-del" : "plugin-diff-add";
  if (kind === "del") return side === "left" ? "plugin-diff-del" : "";
  return side === "right" ? "plugin-diff-add" : "";
}

/** 渲染差异网格；所有行共用一个滚动容器，左右天然对齐 */
function renderGrid(host: HTMLElement, leftText: string, rightText: string): void {
  const rows = buildDiffRows(leftText, rightText);
  host.replaceChildren();
  if (!rows.length) {
    host.append(el("div", "plugin-diff-empty", "两侧均为空"));
    return;
  }

  const grid = el("div", "plugin-diff-grid");
  const limit = Math.min(rows.length, MAX_RENDER_ROWS);
  for (let k = 0; k < limit; k++) {
    const row = rows[k];
    const node = el("div", `plugin-diff-row plugin-diff-${row.kind}`);
    // 列序与截图一致：左文本 | 左行号 ‖ 右行号 | 右文本（行号贴着中间分隔线）
    node.append(
      el(
        "div",
        `plugin-diff-text plugin-diff-left ${kindClass(row.kind, "left")}`,
        row.leftText ?? "",
      ),
      el("div", "plugin-diff-no", row.leftNo === null ? "" : String(row.leftNo)),
      el("div", "plugin-diff-no", row.rightNo === null ? "" : String(row.rightNo)),
      el(
        "div",
        `plugin-diff-text plugin-diff-right ${kindClass(row.kind, "right")}`,
        row.rightText ?? "",
      ),
    );
    grid.append(node);
  }
  host.append(grid);

  if (rows.length > limit) {
    host.append(el("div", "plugin-diff-empty", `内容过大，仅显示前 ${limit} 行`));
  }
}

/** 单侧栏头：标题 + 文件名（选择后显示）+「选择文件…」，返回文件名节点 */
function buildPaneHead(
  row: HTMLElement,
  title: string,
  onPick: () => void,
): HTMLSpanElement {
  const head = el("div", "plugin-diff-pane-head");
  head.append(el("span", "plugin-diff-pane-title", title));
  const fileLabel = el("span", "plugin-diff-file");
  fileLabel.hidden = true;
  const pick = el("button", "plugin-diff-pick", "选择文件…");
  pick.addEventListener("click", onPick);
  head.append(fileLabel, pick);
  row.append(head);
  return fileLabel;
}

/** 挂载文本对比面板；返回清理函数用于关闭时清定时器 */
function mount(host: HTMLElement, ctx: PluginContext): () => void {
  const root = el("div", "plugin-diff");
  const paneHeads = el("div", "plugin-diff-panes");
  const editors = el("div", "plugin-diff-editors");
  const body = el("div", "plugin-diff-body");
  const status = el("div", "plugin-diff-status", "两侧都有内容后自动对比，双击结果可返回编辑");
  body.hidden = true;

  const leftInput = el("textarea", "plugin-diff-input");
  const rightInput = el("textarea", "plugin-diff-input");
  for (const input of [leftInput, rightInput]) {
    input.spellcheck = false;
    input.placeholder = "粘贴文本，或点击右上「选择文件…」";
  }
  editors.append(leftInput, rightInput);

  /** 自动对比的防抖句柄 */
  let compareTimer: number | null = null;

  /** 结果态：隐藏文本域，就地显示差异网格 */
  const showView = (): void => {
    renderGrid(body, leftInput.value, rightInput.value);
    status.textContent = "";
    editors.hidden = true;
    body.hidden = false;
    body.scrollTop = 0;
  };

  /** 编辑态：隐藏结果，露出文本域，焦点放到指定一侧 */
  const showEdit = (side: "left" | "right"): void => {
    body.hidden = true;
    editors.hidden = false;
    (side === "left" ? leftInput : rightInput).focus();
  };

  /** 两侧都有内容才自动切到结果态，避免刚粘完一侧就跳走 */
  const scheduleCompare = (): void => {
    if (compareTimer !== null) window.clearTimeout(compareTimer);
    compareTimer = window.setTimeout(() => {
      compareTimer = null;
      if (leftInput.value && rightInput.value) showView();
    }, AUTO_COMPARE_DELAY_MS);
  };

  const pickFile = (
    input: HTMLTextAreaElement,
    fileLabel: HTMLSpanElement,
    side: "left" | "right",
  ): void => {
    void (async () => {
      try {
        const paths = await ctx.pickFiles();
        if (!paths.length) return;
        const path = paths[0];
        // readFile 返回的内容已统一成 LF，直接放进文本域即可编辑/对比
        const payload = await ctx.readFile(path);
        input.value = payload.content;
        fileLabel.textContent = path.replace(/^.*[\\/]/, "");
        fileLabel.title = payload.path;
        fileLabel.hidden = false;
        if (leftInput.value && rightInput.value) showView();
        else showEdit(side);
      } catch (error) {
        status.textContent = `读取文件失败：${error}`;
      }
    })();
  };

  const leftFileLabel = buildPaneHead(paneHeads, "原文本", () => {
    pickFile(leftInput, leftFileLabel, "left");
  });
  const rightFileLabel = buildPaneHead(paneHeads, "新文本", () => {
    pickFile(rightInput, rightFileLabel, "right");
  });

  leftInput.addEventListener("input", scheduleCompare);
  rightInput.addEventListener("input", scheduleCompare);

  // Ctrl+Enter 立即对比，不必等防抖
  for (const input of [leftInput, rightInput]) {
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        if (compareTimer !== null) {
          window.clearTimeout(compareTimer);
          compareTimer = null;
        }
        showView();
      }
    });
  }

  // 双击任意一侧切回编辑：右侧命中 .plugin-diff-right，其余按左侧处理
  body.addEventListener("dblclick", (event) => {
    const target = event.target as HTMLElement | null;
    showEdit(target?.closest(".plugin-diff-right") ? "right" : "left");
  });

  root.append(paneHeads, editors, body, status);
  host.append(root);
  leftInput.focus();

  return () => {
    if (compareTimer !== null) {
      window.clearTimeout(compareTimer);
      compareTimer = null;
    }
  };
}

const plugin: ToolPlugin = {
  id: "diff",
  title: "文本对比",
  menuId: "tools.diff",
  shortcut: "Ctrl+Shift+D",
  mount,
};

export default plugin;
