import type { EditorState } from "@codemirror/state";
import type { BinaryKind } from "./file-kind";

/**
 * 标签数据模型（纯类型，无运行时逻辑）。
 * Tab 的行为逻辑在 tabs/tab-lifecycle、tab-save 等模块里，这里只描述结构。
 */

/** 超大文本只读浏览状态：记录当前块范围与文件总大小 */
export interface LargeFileInfo {
  total: number;
  /** 当前块起始字节，已对齐到行首 */
  start: number;
  /** 当前块结束字节（不含） */
  end: number;
  encoding: string;
}

/** Git 对比标签的数据快照：两侧内容在打开时已取好，之后只读展示 */
export interface GitDiff {
  /** 去重键：同一文件、同一对版本只复用一个标签 */
  key: string;
  title: string;
  leftLabel: string;
  rightLabel: string;
  /** null 表示该版本里不存在这个文件（未跟踪 / 新增 / 删除） */
  leftText: string | null;
  rightText: string | null;
}

export interface Tab {
  id: string;
  path: string | null;
  title: string;
  dirty: boolean;
  encoding: string;
  eol: "LF" | "CRLF";
  hasBom: boolean;
  mtime: number;
  size: number;
  savedText: string;
  state: EditorState | null;
  loaded: boolean;
  scrollTop: number;
  /** 预览面板的滚动位置：切换标签与关闭后重开时恢复 */
  previewScrollTop: number;
  preview: boolean;
  /** Markdown 分栏预览：左侧编辑、右侧实时预览；仅对 Markdown 生效 */
  split?: boolean;
  error: string | null;
  langApplied: boolean;
  pendingCursor: number | null;
  /** 二进制只读预览类型；为空表示普通文本标签 */
  binary?: BinaryKind;
  /** 超过 100 MB 的文本走只读分块浏览，此时不持有全文 */
  large?: LargeFileInfo;
  /** 画板标签：SVG 文本 + 可视化手绘画布 */
  canvas?: boolean;
  /** HTML 预览是否执行页面脚本；默认关闭，只在当前会话生效 */
  htmlScripts?: boolean;
  /** Git 对比标签：独立标签，渲染在编辑区位置 */
  diff?: GitDiff;
  /** Markdown 预览缓存：内容与路径都没变时直接复用，跳过整页重渲染 */
  previewCacheHtml?: string;
  previewCacheText?: string;
  previewCachePath?: string | null;
}
