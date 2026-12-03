//! 文件类型 → 语法高亮扩展的懒加载表。
//! 官方语言包与 legacy-modes 都只在真正打开对应文件时才 import，
//! 首屏与不相关的标签不承担这些体积；返回 null 表示按纯文本处理。

import { StreamLanguage, foldGutter, foldService, type StreamParser } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { jsonFoldService, jsonLanguage } from "./json-lang";
import { logLanguage } from "./log-lang";
import { batLanguage } from "./bat-lang";

/** XML 家族结构一致，统一用官方 xml 包 */
const XML_EXTENSIONS = new Set([
  "xml",
  "xsd",
  "xsl",
  "xslt",
  "plist",
  "csproj",
  "props",
  "targets",
  "xaml",
  "resx",
  "config",
  "wsdl",
  "rss",
  "atom",
]);

const HTML_EXTENSIONS = new Set(["html", "htm", "xhtml", "vue"]);

const PROPERTIES_EXTENSIONS = new Set(["ini", "properties", "env", "editorconfig"]);

async function legacy(load: () => Promise<StreamParser<unknown>>): Promise<Extension> {
  return StreamLanguage.define(await load());
}

export async function languageSupportFor(title: string): Promise<Extension | null> {
  const lower = title.toLowerCase();
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  const ext = base.includes(".") ? base.slice(base.lastIndexOf(".") + 1) : "";

  if (ext === "md" || ext === "markdown") {
    const { markdown } = await import("@codemirror/lang-markdown");
    return markdown();
  }
  if (ext === "json") {
    return [jsonLanguage, foldGutter(), foldService.of(jsonFoldService)];
  }
  if (ext === "yaml" || ext === "yml") {
    const { yaml } = await import("@codemirror/lang-yaml");
    return yaml();
  }
  if (ext === "toml") {
    return legacy(async () => (await import("@codemirror/legacy-modes/mode/toml")).toml);
  }
  if (XML_EXTENSIONS.has(ext)) {
    const { xml } = await import("@codemirror/lang-xml");
    return [xml(), foldGutter()];
  }
  if (HTML_EXTENSIONS.has(ext)) {
    const { html } = await import("@codemirror/lang-html");
    return [html(), foldGutter()];
  }
  if (ext === "css" || ext === "less") {
    const { css } = await import("@codemirror/lang-css");
    return [css(), foldGutter()];
  }
  if (ext === "scss" || ext === "sass") {
    return legacy(async () => (await import("@codemirror/legacy-modes/mode/sass")).sass);
  }
  if (ext === "js" || ext === "mjs" || ext === "cjs") {
    const { javascript } = await import("@codemirror/lang-javascript");
    return [javascript(), foldGutter()];
  }
  if (ext === "jsx") {
    const { javascript } = await import("@codemirror/lang-javascript");
    return [javascript({ jsx: true }), foldGutter()];
  }
  if (ext === "ts" || ext === "mts" || ext === "cts") {
    const { javascript } = await import("@codemirror/lang-javascript");
    return [javascript({ typescript: true }), foldGutter()];
  }
  if (ext === "tsx") {
    const { javascript } = await import("@codemirror/lang-javascript");
    return [javascript({ jsx: true, typescript: true }), foldGutter()];
  }
  if (ext === "log") {
    return logLanguage;
  }
  if (ext === "sql") {
    return legacy(async () => (await import("@codemirror/legacy-modes/mode/sql")).standardSQL);
  }
  if (PROPERTIES_EXTENSIONS.has(ext) || base.startsWith(".env")) {
    return legacy(async () => (await import("@codemirror/legacy-modes/mode/properties")).properties);
  }
  // .command 是 macOS 上双击运行的 shell 脚本，语法与 sh 一致
  if (ext === "sh" || ext === "bash" || ext === "zsh" || ext === "command") {
    return legacy(async () => (await import("@codemirror/legacy-modes/mode/shell")).shell);
  }
  if (ext === "ps1" || ext === "psm1") {
    return legacy(async () => (await import("@codemirror/legacy-modes/mode/powershell")).powerShell);
  }
  // Windows 批处理没有官方语法包，用自写的流式词法
  if (ext === "bat" || ext === "cmd") {
    return batLanguage;
  }
  if (base === "dockerfile" || ext === "dockerfile") {
    return legacy(async () => (await import("@codemirror/legacy-modes/mode/dockerfile")).dockerFile);
  }
  return null;
}
