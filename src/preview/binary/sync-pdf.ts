import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { basename } from "../../core/format";
import { getUiScale } from "../../ui/ui-zoom";
import {
  readBinary,
  samePath,
  type PdfDocument,
  type PdfLoadingTask,
} from "./shared";

interface SyncPdfSession {
  audio: HTMLAudioElement;
  audioPath: string;
  panel: HTMLElement;
  canvasWrap: HTMLElement;
  canvas: HTMLCanvasElement;
  pageLabel: HTMLElement;
  status: HTMLElement;
  doc: PdfDocument | null;
  task: PdfLoadingTask | null;
  page: number;
  /** 手动翻页后相对「按进度算出的页码」的偏移 */
  offset: number;
  rendering: boolean;
  pending: number | null;
  alive: boolean;
  observer: ResizeObserver | null;
  resizeTimer: number | null;
  onTime: () => void;
}

let syncPdfSession: SyncPdfSession | null = null;
/** 异步加载 PDF 的令牌：换文档或切走标签后丢弃旧结果 */
let syncPdfToken = 0;

export function disposeSyncPdf(): void {
  const session = syncPdfSession;
  syncPdfSession = null;
  syncPdfToken += 1;
  if (!session) return;
  session.alive = false;
  session.audio.removeEventListener("timeupdate", session.onTime);
  session.audio.removeEventListener("seeked", session.onTime);
  session.observer?.disconnect();
  if (session.resizeTimer !== null) window.clearTimeout(session.resizeTimer);
  const task = session.task;
  session.task = null;
  if (task) void task.destroy().catch(() => undefined);
}

/** 关闭/替换某个音频标签时，只有同步 PDF 正挂在该文件上才需要释放 */
export function disposeSyncPdfForPath(path: string): void {
  if (syncPdfSession && samePath(syncPdfSession.audioPath, path)) disposeSyncPdf();
}

/** 按音频进度算出的页码，不考虑手动偏移 */
function syncExpectedPage(session: SyncPdfSession): number {
  const doc = session.doc;
  if (!doc) return 1;
  const duration = session.audio.duration;
  if (!Number.isFinite(duration) || duration <= 0) return 1;
  const progress = Math.min(1, Math.max(0, session.audio.currentTime / duration));
  return Math.min(doc.numPages, Math.max(1, Math.ceil(progress * doc.numPages)));
}

function syncTargetPage(session: SyncPdfSession): number {
  const doc = session.doc;
  if (!doc) return 1;
  return Math.min(doc.numPages, Math.max(1, syncExpectedPage(session) + session.offset));
}

function clearSyncPdfDocument(session: SyncPdfSession): void {
  session.doc = null;
  session.page = 1;
  session.offset = 0;
  session.pending = null;
  session.pageLabel.textContent = "— / —";
  session.status.textContent = "";
  session.canvas.width = 0;
  session.canvas.height = 0;
  const task = session.task;
  session.task = null;
  if (task) void task.destroy().catch(() => undefined);
}

async function paintSyncPdfPage(session: SyncPdfSession): Promise<void> {
  const doc = session.doc;
  if (!doc || !session.alive) return;
  const target = Math.min(doc.numPages, Math.max(1, session.page));
  if (session.rendering) {
    session.pending = target;
    return;
  }
  if (!session.canvasWrap.isConnected) return;
  session.rendering = true;
  try {
    const page = await doc.getPage(target);
    if (!session.alive || session.doc !== doc) return;
    const width = session.panel.clientWidth;
    if (width < 40) {
      // 面板刚插入时可能还没完成布局，下一帧再试
      window.setTimeout(() => {
        if (session.alive && session.doc === doc) void paintSyncPdfPage(session);
      }, 120);
      return;
    }
    const base = page.getViewport({ scale: 1 });
    // 同时受宽度和预览区剩余高度约束，整页塞进面板，避免出现右侧滚动条
    const host = session.canvasWrap.closest<HTMLElement>("#binary-host");
    let availableHeight = 0;
    if (host) {
      const hostRect = host.getBoundingClientRect();
      const wrapRect = session.canvasWrap.getBoundingClientRect();
      availableHeight = host.clientHeight - (wrapRect.top - hostRect.top) - 48;
    }
    const widthScale = width / base.width;
    const heightScale =
      availableHeight > 120 ? availableHeight / base.height : Number.POSITIVE_INFINITY;
    const cssScale = Math.max(0.2, Math.min(widthScale, heightScale));
    const ratio = Math.min((window.devicePixelRatio || 1) * Math.max(1, getUiScale()), 2);
    const viewport = page.getViewport({ scale: cssScale * ratio });
    const canvas = session.canvas;
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    canvas.style.width = `${Math.round(viewport.width / ratio)}px`;
    canvas.style.height = "auto";
    const context = canvas.getContext("2d");
    if (!context) return;
    await page.render({ canvasContext: context, canvas, viewport }).promise;
    if (!session.alive || session.doc !== doc) return;
    session.pageLabel.textContent = `${target} / ${doc.numPages} 页`;
  } catch {
    if (session.alive) session.status.textContent = "PDF 渲染失败";
  } finally {
    session.rendering = false;
    if (session.alive) {
      const pending = session.pending;
      session.pending = null;
      const next = pending ?? session.page;
      // 渲染期间进度可能又前进了，按最新页码再画一次
      if (session.doc === doc && next !== target) {
        session.page = next;
        void paintSyncPdfPage(session);
      }
    }
  }
}

async function loadSyncPdfDocument(session: SyncPdfSession, pdfPath: string): Promise<void> {
  clearSyncPdfDocument(session);
  const token = (syncPdfToken += 1);
  session.status.textContent = "加载 PDF…";

  let pdfjs: typeof import("pdfjs-dist/legacy/build/pdf.mjs");
  let workerSrc: string;
  try {
    [pdfjs, workerSrc] = await Promise.all([
      import("pdfjs-dist/legacy/build/pdf.mjs"),
      import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url").then((mod) => mod.default),
    ]);
  } catch (error) {
    if (session.alive && token === syncPdfToken) {
      session.status.textContent = `PDF 组件加载失败：${String(error)}`;
    }
    return;
  }
  if (!session.alive || token !== syncPdfToken) return;
  pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;

  let doc: PdfDocument | null = null;
  try {
    const task = pdfjs.getDocument({ url: convertFileSrc(pdfPath, "feditor-media") });
    session.task = task as unknown as PdfLoadingTask;
    doc = (await task.promise) as unknown as PdfDocument;
  } catch {
    if (!session.alive || token !== syncPdfToken) return;
    try {
      const bytes = await readBinary(pdfPath);
      if (!session.alive || token !== syncPdfToken) return;
      const task = pdfjs.getDocument({ data: bytes });
      session.task = task as unknown as PdfLoadingTask;
      doc = (await task.promise) as unknown as PdfDocument;
    } catch (error) {
      if (session.alive && token === syncPdfToken) {
        session.status.textContent = `PDF 解析失败：${String(error)}`;
      }
      return;
    }
  }
  if (!session.alive || token !== syncPdfToken || !doc) return;

  session.doc = doc;
  session.offset = 0;
  session.page = syncExpectedPage(session);
  session.status.textContent = "";
  await paintSyncPdfPage(session);
}

function flipSyncPdfPage(session: SyncPdfSession, delta: number): void {
  const doc = session.doc;
  if (!doc) return;
  const expected = syncExpectedPage(session);
  const next = Math.min(doc.numPages, Math.max(1, session.page + delta));
  // 手动翻页后调整偏移，后续播放从新页码继续跟随
  session.offset = next - expected;
  session.page = next;
  void paintSyncPdfPage(session);
}

function syncPdfFollow(session: SyncPdfSession): void {
  if (!session.doc) return;
  const target = syncTargetPage(session);
  if (target !== session.page) {
    session.page = target;
    void paintSyncPdfPage(session);
  }
}

/** 音频预览下方挂一个同目录 PDF 面板，不需要系统文件选择框 */
export function buildSyncPdfPanel(
  card: HTMLElement,
  audio: HTMLAudioElement,
  path: string,
  toolbar: HTMLElement,
): void {
  disposeSyncPdf();

  const panel = document.createElement("div");
  panel.className = "sync-pdf";
  panel.hidden = true;

  const bar = document.createElement("div");
  bar.className = "sync-pdf-bar";
  const label = document.createElement("span");
  label.textContent = "同步 PDF";
  const prev = document.createElement("button");
  prev.textContent = "‹";
  prev.title = "上一页";
  const next = document.createElement("button");
  next.textContent = "›";
  next.title = "下一页";
  const pageLabel = document.createElement("span");
  pageLabel.className = "sync-pdf-page";
  pageLabel.textContent = "— / —";
  const status = document.createElement("span");
  status.className = "sync-pdf-status";
  bar.append(label, prev, pageLabel, next, status);

  const canvasWrap = document.createElement("div");
  canvasWrap.className = "sync-pdf-canvas";
  const canvas = document.createElement("canvas");
  canvasWrap.appendChild(canvas);
  // 外层占满右栏用于测量，内层按 PDF 实际宽度收缩并居中
  const stage = document.createElement("div");
  stage.className = "sync-pdf-stage";
  stage.append(bar, canvasWrap);
  panel.appendChild(stage);
  card.appendChild(panel);

  const session: SyncPdfSession = {
    audio,
    audioPath: path,
    panel,
    canvasWrap,
    canvas,
    pageLabel,
    status,
    doc: null,
    task: null,
    page: 1,
    offset: 0,
    rendering: false,
    pending: null,
    alive: true,
    observer: null,
    resizeTimer: null,
    onTime: () => undefined,
  };
  session.onTime = () => syncPdfFollow(session);
  syncPdfSession = session;
  audio.addEventListener("timeupdate", session.onTime);
  audio.addEventListener("seeked", session.onTime);

  prev.addEventListener("click", () => flipSyncPdfPage(session, -1));
  next.addEventListener("click", () => flipSyncPdfPage(session, 1));

  const observer = new ResizeObserver(() => {
    if (!session.alive || !session.doc) return;
    if (session.resizeTimer !== null) window.clearTimeout(session.resizeTimer);
    session.resizeTimer = window.setTimeout(() => {
      session.resizeTimer = null;
      if (session.alive) void paintSyncPdfPage(session);
    }, 160);
  });
  observer.observe(panel);
  session.observer = observer;

  void invoke<string | null>("find_same_stem_pdf", { path })
    .then((pdfPath) => {
      if (!session.alive) return;
      // 没有同名 PDF 时连面板一起移除，不显示空状态
      if (!pdfPath) {
        panel.remove();
        disposeSyncPdf();
        return;
      }
      panel.hidden = false;
      card.classList.add("has-sync");
      // 右侧只留 PDF：把整套媒体控件挪到左侧音频栏
      const main = card.querySelector<HTMLElement>(".audio-main");
      if (main) {
        main.insertBefore(toolbar, main.querySelector(".media-lyrics"));
      }
      label.textContent = `同步 PDF · ${basename(pdfPath)}`;
      void loadSyncPdfDocument(session, pdfPath);
    })
    .catch(() => {
      if (!session.alive) return;
      panel.remove();
      disposeSyncPdf();
    });
}
