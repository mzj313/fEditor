/**
 * 按文件名/扩展名做分类：是否某种文本格式、是否只读二进制预览、语言显示名。
 * 纯函数集合，不依赖任何状态模块，编辑器 / 预览 / git 各层共用。
 */

export type BinaryKind = "pdf" | "docx" | "audio" | "video" | "image" | "mind" | "archive";

export function isMarkdown(title: string): boolean {
  const lower = title.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown");
}

/** 直接打开 .svg 时按图形预览处理，扩展名大小写不敏感。 */
export function isSvg(title: string): boolean {
  return title.toLowerCase().endsWith(".svg");
}

/** HTML 页面：预览走沙箱 iframe 渲染，不再只是源码着色。 */
export function isHtml(title: string): boolean {
  const lower = title.toLowerCase();
  return lower.endsWith(".html") || lower.endsWith(".htm");
}

/** JSON 文件需要语法高亮与格式化入口，扩展名大小写不敏感。 */
export function isJson(title: string): boolean {
  return title.toLowerCase().endsWith(".json");
}

/** YAML 既需要语法高亮，也需要缩进错误的友好提示。 */
export function isYaml(title: string): boolean {
  const lower = title.toLowerCase();
  return lower.endsWith(".yaml") || lower.endsWith(".yml");
}

/** TOML 官方没有独立语法包，复用 legacy-modes 的流式词法。 */
export function isToml(title: string): boolean {
  return title.toLowerCase().endsWith(".toml");
}

/** CSV/TSV 保留文本编辑能力，同时支持表格预览，扩展名大小写不敏感。 */
export function isCsv(title: string): boolean {
  const lower = title.toLowerCase();
  return lower.endsWith(".csv") || lower.endsWith(".tsv");
}

/** Excel 二进制表格：编辑器内不解析，直接交给系统默认程序（Excel / Numbers）打开 */
export function isExcel(title: string): boolean {
  return /\.(xlsx|xlsm|xlsb|xls)$/i.test(title);
}

/** PDF / Word / 图片 / 音视频 / XMind / 压缩包走只读预览，不进入文本编辑器。 */
export function binaryKindOf(title: string): BinaryKind | null {
  const lower = title.toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".docx")) return "docx";
  // .xmind 是 ZIP 压缩包，只能解包后渲染，无法当文本编辑
  if (lower.endsWith(".xmind")) return "mind";
  if (/\.(png|jpe?g|gif|webp|bmp|ico)$/.test(lower)) return "image";
  if (/\.(mp3|m4a|wav|aac|flac)$/.test(lower)) return "audio";
  if (/\.(mp4|webm)$/.test(lower)) return "video";
  // docx / xmind 已在上面截走，这里剩的都是普通压缩包
  if (/\.(zip|jar|war|apk|xpi|aar)$/.test(lower)) return "archive";
  if (/\.(tar|tgz|gz)$/.test(lower)) return "archive";
  // 暂不解析的压缩格式也归到预览类型：面板会给出明确提示，
  // 避免落到文本读取的「二进制文件，无法以文本方式打开」
  if (/\.(7z|rar|bz2|xz|zst|zipx|cab)$/.test(lower)) return "archive";
  return null;
}

/** 支持只读代码预览的扩展名 → highlight.js 语言名 */
const CODE_PREVIEW_LANGS: Record<string, string> = {
  json: "json",
  jsonc: "json",
  json5: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  properties: "ini",
  env: "ini",
  editorconfig: "ini",
  xml: "xml",
  xsd: "xml",
  xsl: "xml",
  xslt: "xml",
  plist: "xml",
  csproj: "xml",
  props: "xml",
  targets: "xml",
  xaml: "xml",
  resx: "xml",
  config: "xml",
  wsdl: "xml",
  rss: "xml",
  atom: "xml",
  html: "xml",
  htm: "xml",
  xhtml: "xml",
  vue: "xml",
  css: "css",
  less: "less",
  scss: "scss",
  sass: "scss",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  go: "go",
  rs: "rust",
  rb: "ruby",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  cs: "csharp",
  php: "php",
  py: "python",
  lua: "lua",
  r: "r",
  swift: "swift",
  sql: "sql",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  pl: "perl",
  pm: "perl",
};

/** 该文件是否有只读代码预览；返回 highlight.js 语言名，无预览返回 null */
export function codePreviewLanguage(title: string): string | null {
  const unified = title.toLowerCase().replace(/\\/g, "/");
  const name = unified.slice(unified.lastIndexOf("/") + 1);
  if (name === "makefile" || name === "gnumakefile") return "makefile";
  // .env / .env.local 这类没有常规扩展名的配置按 ini 着色
  if (name.startsWith(".env")) return "ini";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  return CODE_PREVIEW_LANGS[name.slice(dot + 1)] ?? null;
}

/** 代码预览语言在状态栏的显示名 */
const CODE_PREVIEW_LABELS: Record<string, string> = {
  json: "JSON",
  yaml: "YAML",
  ini: "INI / TOML",
  xml: "XML / HTML",
  css: "CSS",
  less: "Less",
  scss: "Sass",
  javascript: "JavaScript",
  typescript: "TypeScript",
  java: "Java",
  kotlin: "Kotlin",
  go: "Go",
  rust: "Rust",
  ruby: "Ruby",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  php: "PHP",
  python: "Python",
  lua: "Lua",
  r: "R",
  swift: "Swift",
  sql: "SQL",
  bash: "Shell",
  perl: "Perl",
  makefile: "Makefile",
};

export function languageOf(title: string): string {
  if (isMarkdown(title)) return "Markdown";
  if (isJson(title)) return "JSON";
  if (isYaml(title)) return "YAML";
  if (isToml(title)) return "TOML";
  if (isHtml(title)) return "HTML";
  const binary = binaryKindOf(title);
  if (binary === "pdf") return "PDF 预览";
  if (binary === "docx") return "Word 预览";
  if (binary === "image") return "图片预览";
  if (binary === "audio") return "音频";
  if (binary === "video") return "视频";
  if (binary === "mind") return "思维导图";
  if (binary === "archive") return "压缩包预览";
  if (title.toLowerCase().endsWith(".log")) return "日志";
  const codeLang = codePreviewLanguage(title);
  if (codeLang) return CODE_PREVIEW_LABELS[codeLang] ?? "纯文本";
  return "纯文本";
}
