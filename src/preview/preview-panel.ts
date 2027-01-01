import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import {
  disposeBinaryPreview,
  parkActiveMedia,
  renderBinaryPreview,
  setMediaNavigator,
} from "./binary-preview";
import { message } from "../ui/dialogs";
import type { EditorController } from "../editor/editor";
import { renderMarkdown, renderMermaidDiagrams, resolveLocalImages } from "./preview";
import { renderCsvPreview } from "./csv-preview";
import { renderCodePreview } from "./code-preview";
import { isMindText, parseFreemind, parseOpml } from "./mindmap";
import { disposeMindmap, renderMindmap } from "./mindmap-view";
import { activeText } from "../app/session-state";
import { showTransientStatus, updateStatus } from "../ui/statusbar";
import { codePreviewLanguage, isCsv, isHtml, isMarkdown, isSvg } from "../core/file-kind";
import type { Tab } from "../core/tab-model";
import { type TabStore } from "../tabs/tabs";
import { buildToc, syncTocVisibility } from "./toc";
import { renderWhiteboard } from "./whiteboard";
import { resetPreviewFind } from "../ui/preview-find";
import { showSvgExportMenu } from "./svg-export";

const editorHost = document.getElementById("editor-host") as HTMLDivElement;
const previewWrap = document.getElementById("preview-wrap") as HTMLDivElement;
const previewHost = document.getElementById("preview-host") as HTMLDivElement;
const binaryWrap = document.getElementById("binary-wrap") as HTMLDivElement;
const binaryHost = document.getElementById("binary-host") as HTMLDivElement;
const binaryToolbar = document.getElementById("binary-toolbar") as HTMLDivElement;
const mainEl = document.getElementById("main") as HTMLDivElement;
const splitResizer = document.getElementById("split-resizer") as HTMLDivElement;

let store: TabStore | null = null;
let editor: EditorController | null = null;
let openPath: ((path: string) => Promise<void>) | null = null;
let openMedia: ((path: string) => Promise<void>) | null = null;
/** 切换/重渲染预览时 DOM 会先清空，期间产生的 scroll 不能当成用户滚动记录 */
let suppressScroll = false;
/** 未保存 HTML 的 blob 地址，替换预览时必须回收 */
let unsavedHtmlUrl = "";

function revokeUnsavedHtml(): void {
  if (!unsavedHtmlUrl) return;
  URL.revokeObjectURL(unsavedHtmlUrl);
  unsavedHtmlUrl = "";
}

/** 预览缓存上限：超大文档不缓存，避免整页 HTML 常驻内存 */
const PREVIEW_CACHE_LIMIT = 4 * 1024 * 1024;

/** 依赖在 main.ts 里创建完成后注入，避免模块间循环 import */
export function initPreviewPanel(deps: {
  store: TabStore;
  editor: EditorController;
  openPath: (path: string) => Promise<void>;
  /** 顺序播放 / 列表循环切歌：由外部决定是复用当前标签还是新开 */
  openMedia: (path: string) => Promise<void>;
}): void {
  store = deps.store;
  editor = deps.editor;
  openPath = deps.openPath;
  openMedia = deps.openMedia;
  // 顺序播放 / 列表循环播完需要自动切到同目录下一个音频
  setMediaNavigator((path) => {
    const navigate = openMedia;
    return navigate ? navigate(path) : Promise.resolve();
  });
  // 实时把预览滚动位置记到当前标签，切换标签或关闭重开时用它恢复
  previewHost.addEventListener(
    "scroll",
    () => {
      if (suppressScroll) return;
      const tab = store?.active;
      if (tab) tab.previewScrollTop = previewHost.scrollTop;
    },
    { passive: true },
  );
}

/** 预览渲染完成后恢复上次的滚动位置 */
export function restorePreviewScroll(top: number): void {
  if (previewWrap.hidden) return;
  // 等一帧再设，避免刚插入的内容还没完成布局就把 scrollTop 截断
  requestAnimationFrame(() => {
    if (!previewWrap.hidden && top > 0) previewHost.scrollTop = top;
    // 恢复完成后才重新记录滚动
    suppressScroll = false;
  });
}

/** 分栏左右比例：拖动中间分隔条后记住，重启沿用 */
let splitRatio = Number(localStorage.getItem("fEditor.splitRatio") ?? "0.5");
if (!Number.isFinite(splitRatio)) splitRatio = 0.5;
splitRatio = Math.min(0.8, Math.max(0.2, splitRatio));

function applySplitRatio(): void {
  mainEl.style.gridTemplateColumns =
    `minmax(0, ${splitRatio.toFixed(3)}fr) 5px minmax(0, ${(1 - splitRatio).toFixed(3)}fr)`;
}

/** 拖动分栏分隔条：按主区域宽度换算比例，限制在 20%–80% */
function bindSplitResizer(): void {
  splitResizer.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || !mainEl.classList.contains("split-preview")) return;
    event.preventDefault();
    splitResizer.setPointerCapture(event.pointerId);
    document.body.classList.add("resizing", "resizing-x");
    const rect = mainEl.getBoundingClientRect();
    const usable = Math.max(1, rect.width - splitResizer.offsetWidth);

    const onMove = (moveEvent: PointerEvent): void => {
      splitRatio = Math.min(0.8, Math.max(0.2, (moveEvent.clientX - rect.left) / usable));
      applySplitRatio();
      editor?.view.requestMeasure();
    };
    const finish = (): void => {
      splitResizer.removeEventListener("pointermove", onMove);
      splitResizer.removeEventListener("pointerup", finish);
      splitResizer.removeEventListener("pointercancel", finish);
      document.body.classList.remove("resizing", "resizing-x");
      localStorage.setItem("fEditor.splitRatio", String(splitRatio));
      editor?.view.requestMeasure();
    };

    splitResizer.addEventListener("pointermove", onMove);
    splitResizer.addEventListener("pointerup", finish);
    splitResizer.addEventListener("pointercancel", finish);
  });

  // 双击恢复左右各半
  splitResizer.addEventListener("dblclick", () => {
    splitRatio = 0.5;
    applySplitRatio();
    localStorage.setItem("fEditor.splitRatio", "0.5");
    editor?.view.requestMeasure();
  });
}

bindSplitResizer();

/** 预览布局：分栏时左侧编辑器、右侧预览；否则由整页预览占满 */
function applyPreviewLayout(tab: Tab): void {
  const split = Boolean(tab.split) && isMarkdown(tab.title);
  previewWrap.hidden = false;
  editorHost.hidden = !split;
  splitResizer.hidden = !split;
  mainEl.classList.toggle("split-preview", split);
  if (split) {
    applySplitRatio();
    editor?.view.requestMeasure();
  } else {
    mainEl.style.gridTemplateColumns = "";
  }
}

export function hidePreview(): void {
  mainEl.classList.remove("split-preview");
  mainEl.style.gridTemplateColumns = "";
  splitResizer.hidden = true;
  previewWrap.hidden = true;
  editorHost.hidden = false;
  // 预览内容即将消失，预览查找弹框一并关掉并清掉高亮
  resetPreviewFind();
  // 面板已隐藏，恢复「允许记录滚动」的状态，避免下次预览无法记忆位置
  suppressScroll = false;
  // 文本类思维导图预览的缩放/拖动监听也一并释放
  disposeMindmap();
  // HTML 预览的 iframe 里可能有定时器或音频，离开预览时直接丢弃
  if (previewHost.querySelector(".html-preview")) {
    previewHost.replaceChildren();
    revokeUnsavedHtml();
  }
  if (!binaryWrap.hidden) {
    // 先把正在播放的音视频挪到常驻容器，避免随面板 display:none 一起被隐藏，
    // 否则 WebView2 会中止媒体请求导致播放中断
    parkActiveMedia();
    binaryWrap.hidden = true;
    binaryToolbar.hidden = true;
    // 切回文本标签时释放 pdf.js 的 worker 和画布，避免大文件常驻内存
    disposeBinaryPreview();
  }
  syncTocVisibility();
}

/** 二进制标签展示：隐藏编辑器与 Markdown 预览，显示二进制面板（由 activate 调用） */
export function showBinaryPanel(): void {
  editorHost.hidden = true;
  previewWrap.hidden = true;
  binaryWrap.hidden = false;
}

/**
 * 预览型标签切换时先占位：立刻切到预览面板并显示加载提示，
 * 避免 Markdown 渲染完成前编辑器原文先闪现出来
 */
export function stagePreviewPanel(): void {
  // 清空内容会触发 scroll 归零，先屏蔽记录
  suppressScroll = true;
  revokeUnsavedHtml();
  const hint = document.createElement("div");
  hint.className = "binary-loading";
  hint.textContent = "正在渲染预览…";
  previewHost.replaceChildren(hint);
  previewWrap.hidden = false;
  editorHost.hidden = true;
}

export async function showBinary(tab: Tab): Promise<void> {
  if (!tab.binary || !tab.path) return;
  // 可见性只由 activate 同步决定：这里再改一次会让旧的异步渲染
  // 在切走之后把预览面板重新翻出来
  await renderBinaryPreview(binaryHost, binaryToolbar, tab.path, tab.binary);
}

/** 顺序播放换歌：标签路径已被外部改写，直接重渲染媒体面板 */
export async function refreshBinaryView(tab: Tab): Promise<void> {
  if (!tab.binary || !tab.path) return;
  if (store && store.activeId !== tab.id) return;
  showBinaryPanel();
  await renderBinaryPreview(binaryHost, binaryToolbar, tab.path, tab.binary);
  updateStatus();
}

/** 哪些标签支持「编辑 / 预览」切换：Markdown、HTML、SVG、思维导图文本、CSV 与代码配置 */
export function isPreviewable(title: string): boolean {
  return (
    isMarkdown(title) ||
    isHtml(title) ||
    isSvg(title) ||
    isMindText(title) ||
    isCsv(title) ||
    codePreviewLanguage(title) !== null
  );
}

export async function showPreview(tab: Tab): Promise<void> {
  if (!isPreviewable(tab.title)) return;

  // DOM 即将重建，旧的查找命中节点全部作废，先清掉弹框高亮
  resetPreviewFind();

  // CSV/TSV：表格预览直接取编辑器当前文本，编辑与预览内容实时一致
  if (isCsv(tab.title)) {
    previewHost.replaceChildren();
    renderCsvPreview(previewHost, activeText(tab));
    previewWrap.hidden = false;
    editorHost.hidden = true;
    // 表格没有标题结构，左侧目录一并隐藏
    syncTocVisibility();
    updateStatus();
    return;
  }

  // .mm / .opml 是纯文本 XML：保留编辑能力，预览时按当前编辑器内容解析
  if (isMindText(tab.title)) {
    const text = activeText(tab);
    try {
      const root = tab.title.toLowerCase().endsWith(".mm")
        ? parseFreemind(text)
        : parseOpml(text);
      previewHost.replaceChildren();
      renderMindmap(previewHost, root);
    } catch (error) {
      const box = document.createElement("div");
      box.className = "binary-error";
      box.textContent = `思维导图解析失败：${String(error)}`;
      previewHost.replaceChildren(box);
    }
    previewWrap.hidden = false;
    editorHost.hidden = true;
    // 导图没有标题层级，左侧目录一并隐藏
    syncTocVisibility();
    updateStatus();
    return;
  }

  // HTML 页面：沙箱 iframe 渲染，默认不执行页面脚本
  if (isHtml(tab.title)) {
    renderHtmlPreview(tab);
    previewWrap.hidden = false;
    editorHost.hidden = true;
    // 网页没有 Markdown 标题层级，左侧目录一并隐藏
    syncTocVisibility();
    updateStatus();
    return;
  }

  // 代码 / 配置文件：只读高亮预览，正文仍归编辑器所有（Ctrl+E 切回编辑）
  const codeLang = codePreviewLanguage(tab.title);
  if (codeLang) {
    void renderCodePreview(previewHost, activeText(tab), codeLang);
    previewWrap.hidden = false;
    editorHost.hidden = true;
    // 代码没有标题层级，左侧目录一并隐藏
    syncTocVisibility();
    updateStatus();
    return;
  }

  // 画板标签：SVG 文本驱动的手绘画布，必须在普通 SVG 预览之前分流
  if (tab.canvas) {
    renderWhiteboard(previewHost, tab);
    previewWrap.hidden = false;
    editorHost.hidden = true;
    syncTocVisibility();
    updateStatus();
    return;
  }

  if (isSvg(tab.title)) {
    const text = activeText(tab);
    // 带脚本或内联事件（如 data-open 弹窗交互）的图必须真正执行脚本，
    // img 上下文一律不执行，因此改用沙箱 iframe；纯静态图继续走 img，
    // 既快又不引入任何脚本执行面
    // 交互文档由媒体协议按磁盘路径提供，未保存的草稿没有路径，只能用 img 兜底
    const interactive = hasScripts(text) && Boolean(tab.path);
    previewHost.replaceChildren(
      interactive ? createInteractiveSvgFrame(tab) : createStaticSvgImage(text, tab.title),
    );
    // SVG 没有标题结构，不构建目录；syncTocVisibility 会把左侧目录一起隐藏
    previewWrap.hidden = false;
    editorHost.hidden = true;
    syncTocVisibility();
    updateStatus();
    return;
  }

  const text = activeText(tab);

  // 切回内容未变的文档时直接复用上次结果，跳过 sanitize、mermaid 与图片读取
  if (
    tab.previewCacheHtml &&
    tab.previewCacheText === text &&
    tab.previewCachePath === tab.path
  ) {
    previewHost.innerHTML = tab.previewCacheHtml;
    buildToc();
    applyPreviewLayout(tab);
    syncTocVisibility();
    updateStatus();
    return;
  }

  const html = await renderMarkdown(text);
  if (store && store.activeId !== tab.id) return;

  // mermaid 是异步渲染，先在游离容器里完成再整体换入，避免渲染期间污染可见预览
  const staging = document.createElement("div");
  staging.innerHTML = html;
  await renderMermaidDiagrams(staging);
  if (store && store.activeId !== tab.id) return;

  // 相对路径图片需要以当前文档目录为基准转成本地 data URI
  await resolveLocalImages(staging, tab.path);
  if (store && store.activeId !== tab.id) return;

  // 先取出成品 HTML 再清空 staging，供下次切换直接复用
  const rendered = staging.innerHTML;
  previewHost.replaceChildren(...Array.from(staging.childNodes));
  if (rendered.length <= PREVIEW_CACHE_LIMIT) {
    tab.previewCacheHtml = rendered;
    tab.previewCacheText = text;
    tab.previewCachePath = tab.path;
  } else {
    tab.previewCacheHtml = undefined;
    tab.previewCacheText = undefined;
    tab.previewCachePath = undefined;
  }
  buildToc();
  applyPreviewLayout(tab);
  // markdown 分支也要同步目录显隐，否则左侧目录永远不会出现
  syncTocVisibility();
  updateStatus();
}

/** 图内带脚本或内联事件处理器时需要真正执行，只有 iframe 能做这件事 */
function hasScripts(text: string): boolean {
  return /<script[\s>]/i.test(text) || /\son[a-z]+\s*=/i.test(text);
}

/** 静态 SVG：img + data URI，浏览器不会执行任何脚本 */
function createStaticSvgImage(text: string, title: string): HTMLImageElement {
  const image = document.createElement("img");
  image.className = "svg-preview";
  image.alt = title;
  image.src = `data:image/svg+xml;base64,${utf8Base64(text)}`;
  return image;
}

/**
 * 交互 SVG：交给媒体协议的独立文档渲染。
 * 主文档 CSP 为 script-src 'self' + frame-src 'none'，srcdoc / data: 里的内联脚本
 * 都会被拦；改用 feditor-media 的独立文档，脚本可执行且与主文档不同源，
 * 拿不到应用页面与 Tauri 的 IPC。
 */
function createInteractiveSvgFrame(tab: Tab): HTMLIFrameElement {
  const frame = document.createElement("iframe");
  frame.className = "svg-interactive";
  frame.setAttribute("sandbox", "allow-scripts");
  // 带版本参数，文件改动后不会命中旧缓存
  frame.src = `${convertFileSrc(tab.path as string, "feditor-media")}?wrap=1&v=${tab.mtime}`;
  // 加载失败时给出可见提示，否则打包环境里只会看到一块空白
  frame.addEventListener("error", () =>
    showTransientStatus("SVG 交互预览加载失败"),
  );
  return frame;
}

/**
 * HTML 网页预览：磁盘上的文件交给媒体协议渲染，相对 CSS / 图片 / 字体能正常加载；
 * 有未保存修改或尚未保存的文件改用 blob 展示编辑器当前文本（静态，相对资源不可用）。
 * 默认 static：iframe 空 sandbox + 服务端 CSP，页面脚本不执行；
 * 交互模式只放开 allow-scripts，不给 same-origin，页面依旧碰不到应用接口。
 */
function renderHtmlPreview(tab: Tab): void {
  revokeUnsavedHtml();
  const draft = tab.dirty || !tab.path;
  const scripts = !draft && Boolean(tab.htmlScripts);

  const frame = document.createElement("iframe");
  frame.className = "html-preview";
  frame.title = tab.title;
  frame.setAttribute("sandbox", scripts ? "allow-scripts" : "");
  if (draft) {
    unsavedHtmlUrl = URL.createObjectURL(new Blob([activeText(tab)], { type: "text/html" }));
    frame.src = unsavedHtmlUrl;
  } else {
    // 带版本参数，保存后重新预览不会命中旧页面
    frame.src = `${convertFileSrc(tab.path as string, "feditor-media")}?render=1${scripts ? "&scripts=1" : ""}&v=${tab.mtime}`;
  }
  frame.addEventListener("error", () => showTransientStatus("网页预览加载失败"));

  const bar = document.createElement("div");
  bar.className = "html-preview-bar";
  const hint = document.createElement("span");
  hint.textContent = draft
    ? "未保存：静态预览，相对资源不加载"
    : scripts
      ? "脚本已启用（隔离沙箱）"
      : "静态预览（脚本已禁用）";
  bar.append(hint);
  if (!draft) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "html-preview-toggle";
    toggle.textContent = scripts ? "禁用脚本" : "启用脚本";
    toggle.title = scripts
      ? "改为静态渲染，不执行页面脚本"
      : "执行页面脚本；页面在隔离沙箱中运行，无法访问应用接口";
    toggle.addEventListener("click", () => {
      tab.htmlScripts = !tab.htmlScripts;
      renderHtmlPreview(tab);
    });
    bar.append(toggle);
  }

  const wrap = document.createElement("div");
  wrap.className = "html-preview-wrap";
  wrap.append(frame, bar);
  previewHost.replaceChildren(wrap);
}

export async function togglePreview(): Promise<void> {
  if (!store || !editor) return;
  const tab = store.active;
  if (!tab || tab.large || !isPreviewable(tab.title)) return;
  // 分栏状态下按预览快捷键直接回到纯编辑
  if (tab.split) {
    tab.split = false;
    tab.preview = false;
    hidePreview();
    editor.focus();
    updateStatus();
    return;
  }
  tab.preview = !tab.preview;
  if (tab.preview) {
    await showPreview(tab);
  } else {
    hidePreview();
    editor.focus();
  }
  updateStatus();
}

/** 切换 Markdown 分栏预览：左侧编辑、右侧实时预览 */
export async function toggleSplitPreview(): Promise<void> {
  if (!store || !editor) return;
  const tab = store.active;
  if (!tab || tab.large || tab.binary || tab.diff) return;
  if (!isMarkdown(tab.title)) {
    showTransientStatus("分栏预览仅支持 Markdown");
    return;
  }
  if (tab.split) {
    tab.split = false;
    tab.preview = false;
    hidePreview();
    editor.focus();
  } else {
    tab.split = true;
    tab.preview = true;
    await showPreview(tab);
    editor.focus();
  }
  updateStatus();
}

let liveTimer = 0;
let liveBusy = false;
let liveQueued = false;

/** 编辑器每次修改时调用：分栏模式下防抖刷新右侧预览 */
export function notifyMarkdownEdit(): void {
  const tab = store?.active;
  if (!tab || !tab.split || !tab.preview || !isMarkdown(tab.title)) return;
  window.clearTimeout(liveTimer);
  liveTimer = window.setTimeout(() => void renderLivePreview(tab), 280);
}

async function renderLivePreview(tab: Tab): Promise<void> {
  if (!store || store.activeId !== tab.id || !tab.split || !tab.preview) return;
  // 上一轮还没渲染完时只记一个待办，避免多次渲染互相覆盖
  if (liveBusy) {
    liveQueued = true;
    return;
  }
  liveBusy = true;
  const top = previewHost.scrollTop;
  try {
    await showPreview(tab);
    if (store.activeId === tab.id && tab.split) previewHost.scrollTop = top;
  } finally {
    liveBusy = false;
    if (liveQueued) {
      liveQueued = false;
      liveTimer = window.setTimeout(() => void renderLivePreview(tab), 280);
    }
  }
}

// btoa 只接受 Latin-1，直接传中文会报错，因此先按字节拼成二进制字符串
function utf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunk = 8192; // 分批展开，避免一次性铺开海量参数导致调用栈溢出
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * 预览区链接：本页锚点原地滚动，外链交给系统浏览器，
 * 其余按当前文档目录解析成本地路径后打开（面包屑、文内互链都走这条）。
 */
async function handlePreviewLink(event: MouseEvent): Promise<void> {
  const anchor = (event.target as HTMLElement | null)?.closest("a");
  if (!anchor) return;
  const href = anchor.getAttribute("href") ?? "";
  if (!href) return;

  if (href.startsWith("#")) {
    event.preventDefault();
    const id = decodeURIComponent(href.slice(1));
    const heading = previewHost.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
    // 瞬时定位，与目录点击跳转保持一致
    heading?.scrollIntoView({ block: "start", behavior: "instant" });
    return;
  }
  if (/^(https?:|mailto:)/i.test(href)) {
    event.preventDefault();
    // WebView 里的 window.open 不会交给系统浏览器，走 Rust 的 open_external
    void invoke("open_external", { url: href }).catch((error) =>
      showTransientStatus(`无法打开链接：${error}`),
    );
    return;
  }

  const tab = store?.active;
  if (!tab?.path) return;
  event.preventDefault();
  // 去锚点/查询串并还原百分号编码，再按文档所在目录拼绝对路径
  const clean = decodeURI(href.split("#")[0].split("?")[0]);
  if (!clean) return;
  const sep = tab.path.includes("\\") ? "\\" : "/";
  const dir = tab.path.slice(0, Math.max(tab.path.lastIndexOf("/"), tab.path.lastIndexOf("\\")));
  const joined = /^(?:[a-zA-Z]:[\\/]|[\\/])/.test(clean)
    ? clean
    : `${dir}${sep}${clean.replace(/[/\\]+/g, sep)}`;
  await openPath?.(joined);
}

previewHost.addEventListener("click", (event) => {
  void handlePreviewLink(event);
});

// SVG 预览右键：默认的复制/全选/划词翻译对图形没有意义，屏蔽掉换成导出菜单
previewHost.addEventListener("contextmenu", (event) => {
  const tab = store?.active;
  if (!tab || !isSvg(tab.title)) return;
  event.preventDefault();
  showSvgExportMenu(tab, event);
});

/** 把当前 Markdown 文档渲染成与预览一致的 HTML，交给打印窗口生成 PDF */
export async function printActiveMarkdown(): Promise<void> {
  const tab = store?.active;
  // 大文件只加载了当前块，打印出来会缺内容，直接拒绝
  if (!tab || tab.large || !isMarkdown(tab.title)) {
    showTransientStatus("打印预览目前只支持 Markdown 文件");
    return;
  }
  // 与 showPreview 同一条渲染管线：mermaid 图和本地图片都要转成可独立展示的内容
  const staging = document.createElement("div");
  staging.innerHTML = await renderMarkdown(activeText(tab));
  await renderMermaidDiagrams(staging);
  if (tab.path) await resolveLocalImages(staging, tab.path);

  try {
    await invoke("print_markdown", { html: staging.innerHTML, title: tab.title });
    showTransientStatus("正在生成打印预览…");
  } catch (error) {
    await message(`生成打印预览失败：\n${error}`);
  }
}
