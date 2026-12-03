import { convertFileSrc } from "@tauri-apps/api/core";
import { getUiScale } from "../../ui/ui-zoom";
import {
  currentRenderToken,
  isStale,
  readBinary,
  statusBlock,
  type PdfDocument,
  type PdfLoadingTask,
} from "./shared";

let pdfDocument: PdfDocument | null = null;
let pdfLoadingTask: PdfLoadingTask | null = null;
let pdfObserver: IntersectionObserver | null = null;

let pdfScale = 1;
/** 当前 PDF 容器；界面缩放变化时按它找到已渲染页面去重绘 */
let pdfPagesHost: HTMLElement | null = null;
let pdfCurrentPage = 1;

export function teardownPdf(): void {
  pdfObserver?.disconnect();
  pdfObserver = null;
  pdfDocument = null;
  pdfPagesHost = null;
  const task = pdfLoadingTask;
  pdfLoadingTask = null;
  if (task) {
    void task.destroy().catch(() => undefined);
  }
}

export async function renderPdf(
  host: HTMLElement,
  toolbar: HTMLElement,
  path: string,
  token: number,
): Promise<void> {
  let pdfjs: typeof import("pdfjs-dist/legacy/build/pdf.mjs");
  let workerSrc: string;
  try {
    // 用 legacy 构建：它自带老 API 的 polyfill，macOS 较旧的 WKWebView
    // 缺少 Map.getOrInsertComputed 等新方法，标准构建会直接报错
    [pdfjs, workerSrc] = await Promise.all([
      import("pdfjs-dist/legacy/build/pdf.mjs"),
      import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url").then((mod) => mod.default),
    ]);
  } catch (error) {
    statusBlock(host, `PDF 渲染组件加载失败：${String(error)}`, "error");
    return;
  }
  if (isStale(token)) return;

  pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;

  const failure = await loadPdfDocument(host, pdfjs, path, token);
  if (isStale(token)) return;
  if (failure) {
    statusBlock(host, failure, "error");
    return;
  }
  if (!pdfDocument) return;

  const pagesHost = document.createElement("div");
  pagesHost.className = "pdf-pages";
  host.replaceChildren(pagesHost);
  const updatePage = buildPdfToolbar(toolbar, host, pagesHost);
  await layoutPdfPages(host, pagesHost, token);
  // 懒渲染是排版完成后才建页面占位，工具栏初建时页数还是 0，这里补一次刷新
  updatePage();
}

/**
 * 优先流式加载：pdf.js 通过 Range 请求按需取分片。
 * 自定义协议在某些环境下可能不可用，此时回退到整读，保证 PDF 至少能打开。
 * 返回 null 表示成功，否则是要显示在面板上的错误文本。
 */
async function loadPdfDocument(
  host: HTMLElement,
  pdfjs: typeof import("pdfjs-dist/legacy/build/pdf.mjs"),
  path: string,
  token: number,
): Promise<string | null> {
  try {
    const task = pdfjs.getDocument({ url: convertFileSrc(path, "feditor-media") });
    pdfLoadingTask = task as unknown as PdfLoadingTask;
    pdfDocument = (await task.promise) as unknown as PdfDocument;
    return null;
  } catch (error) {
    // 已经切走标签时失败属正常，不再浪费一次整读
    if (isStale(token)) return null;
    console.warn("PDF 流式加载失败，回退到整读", error);
  }

  if (isStale(token)) return null;
  statusBlock(host, "正在读取文件…", "loading");

  try {
    const bytes = await readBinary(path);
    if (isStale(token)) return null;
    const task = pdfjs.getDocument({ data: bytes });
    pdfLoadingTask = task as unknown as PdfLoadingTask;
    pdfDocument = (await task.promise) as unknown as PdfDocument;
    return null;
  } catch (error) {
    return `PDF 解析失败：${String(error)}`;
  }
}

function buildPdfToolbar(
  toolbar: HTMLElement,
  host: HTMLElement,
  pagesHost: HTMLElement,
): () => void {
  toolbar.hidden = false;
  const zoomOut = document.createElement("button");
  zoomOut.textContent = "−";
  zoomOut.title = "缩小";
  const zoomText = document.createElement("span");
  zoomText.className = "pdf-zoom";
  const zoomIn = document.createElement("button");
  zoomIn.textContent = "＋";
  zoomIn.title = "放大";
  const pageText = document.createElement("span");
  pageText.className = "pdf-page-num";
  const first = document.createElement("button");
  first.textContent = "⤒";
  first.title = "回到第一页";
  first.addEventListener("click", () => host.scrollTo({ top: 0, behavior: "smooth" }));

  const applyZoom = async (next: number): Promise<void> => {
    pdfScale = Math.min(3, Math.max(0.4, next));
    zoomText.textContent = `${Math.round(pdfScale * 100)}%`;
    await layoutPdfPages(host, pagesHost, currentRenderToken());
    updatePage();
  };
  zoomOut.addEventListener("click", () => void applyZoom(pdfScale - 0.2));
  zoomIn.addEventListener("click", () => void applyZoom(pdfScale + 0.2));

  const updatePage = (): void => {
    const pages = Array.from(pagesHost.children) as HTMLElement[];
    const mid = host.scrollTop + host.clientHeight / 2;
    let current = 1;
    for (const page of pages) {
      if (page.offsetTop <= mid) current = Number(page.dataset.page ?? current);
    }
    pdfCurrentPage = current;
    pageText.textContent = `第 ${current} / ${pages.length} 页`;
  };
  host.onscroll = updatePage;

  pdfScale = 1;
  zoomText.textContent = "100%";
  toolbar.replaceChildren(first, zoomOut, zoomText, zoomIn, pageText);
  updatePage();
  return updatePage;
}

async function layoutPdfPages(
  host: HTMLElement,
  pagesHost: HTMLElement,
  token: number,
): Promise<void> {
  if (!pdfDocument) return;
  pdfObserver?.disconnect();
  pdfObserver = null;
  pagesHost.replaceChildren();
  pdfPagesHost = pagesHost;

  const width = Math.max(320, host.clientWidth - 48);
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const holder = entry.target as HTMLElement;
        observer.unobserve(holder);
        void paintPdfPage(holder, token);
      }
    },
    { root: host, rootMargin: "300px 0px" },
  );
  pdfObserver = observer;

  for (let number = 1; number <= pdfDocument.numPages; number += 1) {
    const page = await pdfDocument.getPage(number);
    if (isStale(token)) return;
    // 先按 100% 的页面宽度算出占位高度，避免滚动时页面高度跳动
    const base = page.getViewport({ scale: 1 });
    const scale = (width / base.width) * pdfScale;
    const viewport = page.getViewport({ scale });
    const holder = document.createElement("div");
    holder.className = "pdf-page";
    holder.dataset.page = String(number);
    holder.style.width = `${viewport.width}px`;
    holder.style.height = `${viewport.height}px`;
    pagesHost.appendChild(holder);
    observer.observe(holder);
  }
}

async function paintPdfPage(holder: HTMLElement, token: number): Promise<void> {
  if (!pdfDocument || isStale(token)) return;
  const number = Number(holder.dataset.page ?? 1);
  const page = await pdfDocument.getPage(number);
  if (isStale(token)) return;
  const width = parseFloat(holder.style.width);
  const base = page.getViewport({ scale: 1 });
  // 界面用 transform 缩放，不会重排重绘：画布必须按「屏幕像素比 × 界面缩放」
  // 栅格化，否则非 100% 时位图被拉伸而发糊。上限 3 防止高倍率下画布过大爆内存。
  const uiScale = Math.max(1, getUiScale());
  const ratio = Math.min((window.devicePixelRatio || 1) * uiScale, 3);
  const viewport = page.getViewport({ scale: (width / base.width) * ratio });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  const context = canvas.getContext("2d");
  if (!context) return;
  await page.render({ canvasContext: context, canvas, viewport }).promise;
  if (isStale(token)) return;
  holder.replaceChildren(canvas);
  holder.dataset.painted = "1";
}

/** 界面缩放变化后重绘已渲染的 PDF 页（防抖合并连续手势），未渲染的页交给懒加载 */
let pdfRepaintTimer: number | null = null;

function schedulePdfRepaint(): void {
  if (!pdfPagesHost) return;
  if (pdfRepaintTimer !== null) window.clearTimeout(pdfRepaintTimer);
  pdfRepaintTimer = window.setTimeout(() => {
    pdfRepaintTimer = null;
    if (!pdfPagesHost) return;
    const holders = pdfPagesHost.querySelectorAll<HTMLElement>(".pdf-page[data-painted]");
    holders.forEach((holder) => void paintPdfPage(holder, currentRenderToken()));
  }, 250);
}

window.addEventListener("ui-scale-changed", schedulePdfRepaint);
