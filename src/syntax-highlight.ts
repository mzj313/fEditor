//! 预览用语法高亮：highlight.js 只在真正出现代码预览/代码块时才按需加载，
//! 首屏与普通文本标签不承担这部分体积。

import type { HLJSApi } from "highlight.js";

let highlighter: HLJSApi | null = null;
let loading: Promise<HLJSApi> | null = null;

export function ensureHighlighter(): Promise<HLJSApi> {
  if (!loading) {
    loading = import("highlight.js/lib/common")
      .then((mod) => {
        highlighter = (mod.default ?? mod) as HLJSApi;
        return highlighter;
      })
      // 加载失败不缓存失败结果：下次切预览还有机会重试
      .catch((error) => {
        loading = null;
        throw error;
      });
  }
  return loading;
}

/** 同步取已加载的实例：Markdown 的 fence 渲染必须是同步的，只能提前 await */
export function loadedHighlighter(): HLJSApi | null {
  return highlighter;
}

/** 常见写法 → highlight.js 语言名；跳转失败（未收录）由调用方检查 getLanguage */
const ALIASES: Record<string, string> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  sh: "bash",
  zsh: "bash",
  shell: "bash",
  py: "python",
  yml: "yaml",
  htm: "xml",
  html: "xml",
  xhtml: "xml",
  vue: "xml",
  toml: "ini",
  properties: "ini",
  conf: "ini",
  env: "ini",
  editorconfig: "ini",
  h: "c",
  hpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  cs: "csharp",
  kt: "kotlin",
  kts: "kotlin",
  rs: "rust",
  rb: "ruby",
  pl: "perl",
  pm: "perl",
  md: "markdown",
  sass: "scss",
};

/** 返回 highlight.js 认识的语言名；不认识（含 mermaid）返回 null 交给原样转义 */
export function canonicalLanguage(lang: string): string | null {
  const key = lang.trim().toLowerCase();
  if (!key) return null;
  const name = ALIASES[key] ?? key;
  return highlighter?.getLanguage(name) ? name : null;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** 高亮成 HTML；未知语言或加载失败退回纯文本转义，保证内容完整显示 */
export async function highlightToHtml(text: string, lang: string | null): Promise<string> {
  try {
    const hljs = await ensureHighlighter();
    const name = lang && hljs.getLanguage(lang) ? lang : "plaintext";
    return hljs.highlight(text, { language: name, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(text);
  }
}
