//! 代码 / 配置文件的只读高亮预览：内容直接取编辑器当前文本，
//! 高亮结果异步回填；预览期间正文仍由编辑器持有，Ctrl+E 可随时切回编辑。

import { highlightToHtml } from "../editor/syntax-highlight";

/** 高亮上限：再大的文本只做转义展示，避免一次性分词卡住界面 */
const MAX_HIGHLIGHT_CHARS = 2 * 1024 * 1024;

export async function renderCodePreview(
  host: HTMLElement,
  text: string,
  lang: string,
): Promise<void> {
  const wrap = document.createElement("div");
  wrap.className = "code-preview";
  const pre = document.createElement("pre");
  pre.className = "hljs";
  const code = document.createElement("code");
  code.className = `hljs language-${lang}`;
  // 先用纯文本占位：textContent 自带转义，高亮完成前界面也不空白
  code.textContent = text;
  pre.appendChild(code);
  wrap.appendChild(pre);
  if (text.length > MAX_HIGHLIGHT_CHARS) {
    const hint = document.createElement("div");
    hint.className = "code-preview-hint";
    hint.textContent = "文件较大，已跳过语法着色，仅显示原文。";
    wrap.appendChild(hint);
  }
  host.replaceChildren(wrap);

  if (text.length > MAX_HIGHLIGHT_CHARS || !text.trim()) return;
  const html = await highlightToHtml(text, lang);
  // 高亮期间用户可能已经切走或切回编辑，节点被替换后不再回填旧内容
  if (code.isConnected) code.innerHTML = html;
}
