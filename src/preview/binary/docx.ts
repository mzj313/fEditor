import { invoke } from "@tauri-apps/api/core";
import { extractDocxHeadings } from "../docx-toc";
import { buildDocxToc, resetDocxToc, type TocItem } from "../toc";
import { isStale, statusBlock } from "./shared";

export async function renderDocx(
  host: HTMLElement,
  bytes: Uint8Array,
  token: number,
  path: string | null,
): Promise<void> {
  // 旧目录立即失效：重复打开同一文件或渲染失败时都不会残留上一个文档的目录
  resetDocxToc();
  let renderAsync: typeof import("docx-preview").renderAsync;
  try {
    ({ renderAsync } = await import("docx-preview"));
  } catch (error) {
    statusBlock(host, `Word 渲染组件加载失败：${String(error)}`, "error");
    return;
  }
  if (isStale(token)) return;

  const body = document.createElement("div");
  body.className = "docx-body";
  // docx-preview 把页面样式写进这个容器，必须真的挂到 DOM 上样式才生效
  const styleHost = document.createElement("div");
  styleHost.className = "docx-style";
  body.appendChild(styleHost);
  const pages = document.createElement("div");
  pages.className = "docx-pages";
  body.appendChild(pages);
  host.replaceChildren(body);

  try {
    const buffer = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    await renderAsync(buffer, pages, styleHost, {
      className: "docx",
      inWrapper: true,
      breakPages: true,
      ignoreLastRenderedPageBreak: true,
      renderHeaders: true,
      renderFooters: true,
      useBase64URL: true,
    });
  } catch (error) {
    if (isStale(token)) return;
    statusBlock(host, `Word 解析失败：${String(error)}`, "error");
    return;
  }
  if (isStale(token)) return;

  sanitizeDocx(pages);
  holdDocxLinks(pages);
  buildDocxTocPanel(path, bytes, pages);
}

/**
 * Word 目录：从 docx 的 XML 解析标题，再映射回 docx-preview 渲染出的段落元素。
 * 解析与 DOM 映射都在渲染完成后进行，失败或无标题时目录面板保持隐藏。
 */
function buildDocxTocPanel(
  path: string | null,
  bytes: Uint8Array,
  pages: HTMLElement,
): void {
  if (!path) return;
  let entries: ReturnType<typeof extractDocxHeadings> = [];
  try {
    entries = extractDocxHeadings(bytes);
  } catch {
    return;
  }
  if (entries.length === 0) {
    buildDocxToc(path, []);
    return;
  }

  // docx-preview 每个正文 w:p 渲染一个 <p>；页眉页脚是 <header>/<footer> 标签容器，
  // 其中的段落不计入正文序号，必须排除否则标题映射整体错位
  const paragraphs = Array.from(pages.querySelectorAll("p")).filter(
    (p) => !p.closest("header, footer"),
  );
  const items: TocItem[] = [];
  for (const entry of entries) {
    let target: HTMLParagraphElement | undefined = paragraphs[entry.paraIndex];
    // 序号对应可能因渲染差异错位，文本不一致时按精确文本全量匹配兜底
    if (!target || (target.textContent ?? "").trim() !== entry.text) {
      target = paragraphs.find((p) => (p.textContent ?? "").trim() === entry.text);
    }
    if (!target) continue;
    items.push({
      level: entry.level,
      text: entry.text,
      onClick: () => target?.scrollIntoView({ block: "start", behavior: "instant" }),
    });
  }
  buildDocxToc(path, items);
}

/** docx 是外部文件，渲染出来的 HTML 不能带脚本和远程资源 */
function sanitizeDocx(root: HTMLElement): void {
  root.querySelectorAll("script, iframe, object, embed").forEach((node) => node.remove());
  root.querySelectorAll<HTMLElement>("*").forEach((node) => {
    for (const attr of Array.from(node.attributes)) {
      if (/^on/i.test(attr.name) || attr.value.trim().toLowerCase().startsWith("javascript:")) {
        node.removeAttribute(attr.name);
      }
    }
    if (node instanceof HTMLImageElement && /^https?:/i.test(node.src)) {
      // 远程图片会泄露打开行为，直接移除，避免打开文档就发网络请求
      node.removeAttribute("src");
    }
  });
}

/** 文档里的外链交给系统浏览器，避免把 WebView 本身导航走 */
function holdDocxLinks(root: HTMLElement): void {
  root.addEventListener("click", (event) => {
    const anchor = (event.target as HTMLElement | null)?.closest("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href") ?? "";
    if (!/^(https?:|mailto:)/i.test(href)) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    // WebView 里的 window.open 不会交给系统浏览器，走 Rust 的 open_external
    void invoke("open_external", { url: href }).catch(() => undefined);
  });
}
