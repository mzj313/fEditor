import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { basename } from "../../core/format";
import { getUiScale } from "../../ui/ui-zoom";
import {
  readBinary,
  samePath,
  type PdfDocument,
  type PdfLoadingTask,
} from "./shared";

/** 自动跟随开关全局持久化：下次打开音频沿用同一选择 */
const SYNC_AUTO_KEY = "fEditor.syncPdfAuto";

function getSyncAuto(): boolean {
  return localStorage.getItem(SYNC_AUTO_KEY) !== "0";
}

function setSyncAuto(enabled: boolean): void {
  localStorage.setItem(SYNC_AUTO_KEY, enabled ? "1" : "0");
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}:${String(rest).padStart(2, "0")}`;
}

/** 同步偏移：time 为秒（加到音频时间上），page 为整页偏移 */
interface SyncOffsets {
  time: number;
  page: number;
}

const OFFSET_KEY_PREFIX = "fEditor.syncOffset:";
/** 微调会连续触发（拖动进度条），延迟写盘避免频繁同步 IO */
let offsetSaveTimer: number | null = null;
let pendingOffsetSave: { key: string; value: SyncOffsets } | null = null;

function offsetStorageKey(audioPath: string, pdfPath: string): string {
  // 只统一路径分隔符；不去大小写，避免 Linux 上仅大小写不同的文件串到一条记录
  const normalize = (value: string): string => value.replace(/\\/g, "/");
  return `${OFFSET_KEY_PREFIX}${normalize(audioPath)}|${normalize(pdfPath)}`;
}

function readSyncOffsets(audioPath: string, pdfPath: string): SyncOffsets {
  try {
    const raw = localStorage.getItem(offsetStorageKey(audioPath, pdfPath));
    if (!raw) return { time: 0, page: 0 };
    const parsed = JSON.parse(raw) as Partial<SyncOffsets>;
    const time = Number(parsed.time);
    const page = Number(parsed.page);
    return {
      time: Number.isFinite(time) ? Math.min(3600, Math.max(-3600, Math.round(time))) : 0,
      page: Number.isFinite(page) ? Math.min(999, Math.max(-999, Math.round(page))) : 0,
    };
  } catch {
    return { time: 0, page: 0 };
  }
}

function flushSyncOffsetsSave(): void {
  if (offsetSaveTimer !== null) {
    window.clearTimeout(offsetSaveTimer);
    offsetSaveTimer = null;
  }
  const pending = pendingOffsetSave;
  pendingOffsetSave = null;
  if (!pending) return;
  try {
    localStorage.setItem(pending.key, JSON.stringify(pending.value));
  } catch {
    // 存储不可用时只保留本次会话内的偏移
  }
}

function scheduleSyncOffsetsSave(session: SyncPdfSession): void {
  if (!session.pdfPath) return;
  pendingOffsetSave = {
    key: offsetStorageKey(session.audioPath, session.pdfPath),
    value: { time: session.timeOffset, page: session.offset },
  };
  if (offsetSaveTimer !== null) window.clearTimeout(offsetSaveTimer);
  offsetSaveTimer = window.setTimeout(flushSyncOffsetsSave, 300);
}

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
  pdfPath: string;
  /** 手动翻页后相对「按进度算出的页码」的偏移（整页） */
  offset: number;
  /** 时间偏移（秒）：加到音频时间上算页码，正数表示 PDF 提前 */
  timeOffset: number;
  timeOffsetText: HTMLElement;
  pageOffsetText: HTMLElement;
  /** 是否按播放进度自动翻页；关闭后只能手动翻页 */
  auto: boolean;
  /** 相对「整页适配」的缩放倍数，1 表示整页塞进面板 */
  zoom: number;
  zoomText: HTMLElement;
  statProgress: HTMLElement;
  statPage: HTMLElement;
  statTime: HTMLElement;
  stateText: HTMLElement;
  switchButton: HTMLButtonElement;
  progressRow: HTMLElement;
  progressInput: HTMLInputElement;
  progressText: HTMLElement;
  rendering: boolean;
  pending: number | null;
  /** 渲染期间改了缩放：结束后按最新倍率再画一次 */
  repaint: boolean;
  alive: boolean;
  observer: ResizeObserver | null;
  resizeTimer: number | null;
  onTime: () => void;
}

let syncPdfSession: SyncPdfSession | null = null;
/** 异步加载 PDF 的令牌：换文档或切走标签后丢弃旧结果 */
let syncPdfToken = 0;

export function disposeSyncPdf(): void {
  // 关掉前把还没落盘的偏移写进去，避免最后一次微调丢失
  flushSyncOffsetsSave();
  const session = syncPdfSession;
  syncPdfSession = null;
  syncPdfToken += 1;
  if (!session) return;
  session.alive = false;
  session.audio.removeEventListener("timeupdate", session.onTime);
  session.audio.removeEventListener("seeked", session.onTime);
  session.audio.removeEventListener("loadedmetadata", session.onTime);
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
  // 时间偏移先把音频时间整体平移：正数等于让 PDF 提前
  const adjusted = session.audio.currentTime + session.timeOffset;
  const progress = Math.min(1, Math.max(0, adjusted / duration));
  return Math.min(doc.numPages, Math.max(1, Math.ceil(progress * doc.numPages)));
}

function syncTargetPage(session: SyncPdfSession): number {
  const doc = session.doc;
  if (!doc) return 1;
  return Math.min(doc.numPages, Math.max(1, syncExpectedPage(session) + session.offset));
}

function formatOffsetSeconds(value: number): string {
  if (!value) return "0s";
  return `${value > 0 ? "+" : ""}${value}s`;
}

function formatOffsetPages(value: number): string {
  if (!value) return "0页";
  return `${value > 0 ? "+" : ""}${value}页`;
}

/** 刷新左侧同步控制卡片：进度、页码、播放时间、偏移与开关状态 */
function refreshSyncStats(session: SyncPdfSession): void {
  const duration = session.audio.duration;
  const progress =
    Number.isFinite(duration) && duration > 0
      ? Math.min(1, Math.max(0, session.audio.currentTime / duration))
      : 0;
  const total = session.doc?.numPages ?? 0;
  session.statProgress.textContent = `${Math.round(progress * 100)}%`;
  session.statPage.textContent = total ? `${session.page}/${total}` : "—/—";
  session.statTime.textContent = formatClock(session.audio.currentTime);
  session.progressInput.max = String(Math.max(1, total));
  session.progressInput.value = String(session.page);
  session.progressInput.disabled = total === 0;
  session.progressText.textContent = total ? `${session.page}/${total}` : "—/—";
  session.timeOffsetText.textContent = formatOffsetSeconds(session.timeOffset);
  session.pageOffsetText.textContent = formatOffsetPages(session.offset);
  session.stateText.textContent = session.auto ? "✓ 自动跟随已开启" : "手动翻页模式";
  session.stateText.classList.toggle("on", session.auto);
  session.switchButton.classList.toggle("on", session.auto);
  session.switchButton.setAttribute("aria-pressed", String(session.auto));
}

function resetSyncZoom(session: SyncPdfSession): void {
  session.zoom = 1;
  session.zoomText.textContent = "100%";
  session.canvasWrap.classList.remove("is-zoomed");
  session.canvasWrap.style.removeProperty("max-height");
}

function clearSyncPdfDocument(session: SyncPdfSession): void {
  session.doc = null;
  session.page = 1;
  session.offset = 0;
  session.timeOffset = 0;
  session.pending = null;
  resetSyncZoom(session);
  session.pageLabel.textContent = "— / —";
  session.status.textContent = "";
  session.canvas.width = 0;
  session.canvas.height = 0;
  const task = session.task;
  session.task = null;
  if (task) void task.destroy().catch(() => undefined);
  refreshSyncStats(session);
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
    // 默认同时受宽度和剩余高度约束，整页塞进面板；放大后允许滚动查看
    const host = session.canvasWrap.closest<HTMLElement>("#binary-host");
    let availableHeight = 0;
    if (host) {
      const hostRect = host.getBoundingClientRect();
      const wrapRect = session.canvasWrap.getBoundingClientRect();
      // 底部进度条也要占高度，先预留出来，否则整页会多出一截触发滚动
      const progressHeight = session.progressRow.isConnected
        ? session.progressRow.getBoundingClientRect().height + 10
        : 0;
      availableHeight =
        host.clientHeight - (wrapRect.top - hostRect.top) - 48 - progressHeight;
    }
    const widthScale = width / base.width;
    const heightScale =
      availableHeight > 120 ? availableHeight / base.height : Number.POSITIVE_INFINITY;
    const fitScale = Math.max(0.2, Math.min(widthScale, heightScale));
    const cssScale = fitScale * session.zoom;
    const zoomed = session.zoom > 1.001;
    session.canvasWrap.classList.toggle("is-zoomed", zoomed);
    if (zoomed && availableHeight > 120) {
      session.canvasWrap.style.maxHeight = `${Math.round(availableHeight)}px`;
    } else {
      session.canvasWrap.style.removeProperty("max-height");
    }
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
    refreshSyncStats(session);
  } catch {
    if (session.alive) session.status.textContent = "PDF 渲染失败";
  } finally {
    session.rendering = false;
    if (session.alive && session.doc === doc) {
      const pending = session.pending;
      session.pending = null;
      if (pending !== null) session.page = pending;
      // 渲染期间页码或缩放变了，按最新状态再画一次
      if (pending !== null || session.repaint) {
        session.repaint = false;
        void paintSyncPdfPage(session);
      }
    }
  }
}

async function loadSyncPdfDocument(session: SyncPdfSession, pdfPath: string): Promise<void> {
  clearSyncPdfDocument(session);
  // 同一对音频+PDF 上次的微调结果在加载时恢复
  session.pdfPath = pdfPath;
  const saved = readSyncOffsets(session.audioPath, pdfPath);
  session.timeOffset = saved.time;
  session.offset = saved.page;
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
  session.page = syncTargetPage(session);
  session.status.textContent = "";
  refreshSyncStats(session);
  await paintSyncPdfPage(session);
}

/** 跳到指定页：自动跟随下同步调整偏移，保证后续播放从新位置继续 */
function goToSyncPdfPage(session: SyncPdfSession, page: number): void {
  const doc = session.doc;
  if (!doc) return;
  const next = Math.min(doc.numPages, Math.max(1, Math.round(page)));
  if (next === session.page) return;
  if (session.auto) {
    session.offset = next - syncExpectedPage(session);
    scheduleSyncOffsetsSave(session);
  }
  session.page = next;
  refreshSyncStats(session);
  void paintSyncPdfPage(session);
}

function flipSyncPdfPage(session: SyncPdfSession, delta: number): void {
  goToSyncPdfPage(session, session.page + delta);
}

/** 偏移改动后立即按新值定位，并延迟写入「音频+PDF」对应的本地记录 */
function applySyncOffsets(session: SyncPdfSession): void {
  scheduleSyncOffsetsSave(session);
  const doc = session.doc;
  if (doc) {
    session.page = Math.min(doc.numPages, Math.max(1, syncTargetPage(session)));
  }
  refreshSyncStats(session);
  if (doc) void paintSyncPdfPage(session);
}

function adjustSyncTimeOffset(session: SyncPdfSession, delta: number): void {
  const next = Math.min(3600, Math.max(-3600, session.timeOffset + delta));
  if (next === session.timeOffset) return;
  session.timeOffset = next;
  applySyncOffsets(session);
}

function adjustSyncPageOffset(session: SyncPdfSession, delta: number): void {
  const next = Math.min(999, Math.max(-999, session.offset + delta));
  if (next === session.offset) return;
  session.offset = next;
  applySyncOffsets(session);
}

function syncPdfFollow(session: SyncPdfSession): void {
  if (!session.doc) return;
  const target = syncTargetPage(session);
  if (target !== session.page) {
    session.page = target;
    refreshSyncStats(session);
    void paintSyncPdfPage(session);
  }
}

function barButton(text: string, title: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.textContent = text;
  button.title = title;
  return button;
}

function buildSyncControl(): {
  box: HTMLElement;
  switchButton: HTMLButtonElement;
  statProgress: HTMLElement;
  statPage: HTMLElement;
  statTime: HTMLElement;
  stateText: HTMLElement;
  timeOffsetText: HTMLElement;
  pageOffsetText: HTMLElement;
  timeMinus: HTMLButtonElement;
  timePlus: HTMLButtonElement;
  pageMinus: HTMLButtonElement;
  pagePlus: HTMLButtonElement;
  offsetReset: HTMLButtonElement;
} {
  const box = document.createElement("div");
  box.className = "sync-control";

  const head = document.createElement("div");
  head.className = "sync-control-head";
  const title = document.createElement("span");
  title.textContent = "同步控制";
  const switchButton = document.createElement("button");
  switchButton.className = "sync-switch";
  switchButton.title = "自动跟随：开启后 PDF 随播放进度自动翻页";
  switchButton.setAttribute("aria-pressed", "true");
  switchButton.appendChild(document.createElement("span"));
  head.append(title, switchButton);

  const stats = document.createElement("div");
  stats.className = "sync-control-stats";
  const makeStat = (labelText: string): { cell: HTMLElement; value: HTMLElement } => {
    const cell = document.createElement("div");
    const label = document.createElement("span");
    label.textContent = labelText;
    const value = document.createElement("strong");
    value.textContent = "—";
    cell.append(label, value);
    return { cell, value };
  };
  const progress = makeStat("当前进度");
  const page = makeStat("当前页码");
  const time = makeStat("播放时间");
  stats.append(progress.cell, page.cell, time.cell);

  const stateText = document.createElement("div");
  stateText.className = "sync-control-state";

  // 微调区：时间偏移（秒）和页码偏移（整页）都可以临时加一个偏移量
  const offsetBox = document.createElement("div");
  offsetBox.className = "sync-offset";
  const offsetHead = document.createElement("div");
  offsetHead.className = "sync-offset-head";
  const offsetTitle = document.createElement("span");
  offsetTitle.textContent = "同步偏移";
  const offsetReset = document.createElement("button");
  offsetReset.className = "sync-offset-reset";
  offsetReset.textContent = "重置";
  offsetReset.title = "把时间偏移和页码偏移都归零";
  offsetHead.append(offsetTitle, offsetReset);

  const makeOffsetRow = (
    labelText: string,
    minusText: string,
    plusText: string,
    minusTitle: string,
    plusTitle: string,
  ): {
    row: HTMLElement;
    value: HTMLElement;
    minus: HTMLButtonElement;
    plus: HTMLButtonElement;
  } => {
    const row = document.createElement("div");
    row.className = "sync-offset-row";
    const label = document.createElement("span");
    label.className = "sync-offset-label";
    label.textContent = labelText;
    const minus = document.createElement("button");
    minus.textContent = minusText;
    minus.title = minusTitle;
    const value = document.createElement("strong");
    value.className = "sync-offset-value";
    value.textContent = "0";
    const plus = document.createElement("button");
    plus.textContent = plusText;
    plus.title = plusTitle;
    row.append(label, minus, value, plus);
    return { row, value, minus, plus };
  };

  const timeRow = makeOffsetRow("时间", "−5s", "+5s", "PDF 往回 5 秒", "PDF 往前 5 秒");
  const pageRow = makeOffsetRow("页码", "−1", "+1", "PDF 往回 1 页", "PDF 往前 1 页");
  offsetBox.append(offsetHead, timeRow.row, pageRow.row);

  box.append(head, stats, offsetBox, stateText);
  return {
    box,
    switchButton,
    statProgress: progress.value,
    statPage: page.value,
    statTime: time.value,
    stateText,
    timeOffsetText: timeRow.value,
    pageOffsetText: pageRow.value,
    timeMinus: timeRow.minus,
    timePlus: timeRow.plus,
    pageMinus: pageRow.minus,
    pagePlus: pageRow.plus,
    offsetReset,
  };
}

/** 音频预览下方挂一个同目录 PDF 面板，不需要系统文件选择框 */
export function buildSyncPdfPanel(
  card: HTMLElement,
  audio: HTMLAudioElement,
  path: string,
  toolbar: HTMLElement,
): Promise<void> {
  disposeSyncPdf();

  const panel = document.createElement("div");
  panel.className = "sync-pdf";
  panel.hidden = true;

  const bar = document.createElement("div");
  bar.className = "sync-pdf-bar";
  const label = document.createElement("span");
  label.textContent = "同步 PDF";
  const prev = barButton("‹", "上一页（←）");
  const next = barButton("›", "下一页（→）");
  const pageLabel = document.createElement("span");
  pageLabel.className = "sync-pdf-page";
  pageLabel.textContent = "— / —";
  const status = document.createElement("span");
  status.className = "sync-pdf-status";

  // 右侧缩放组：100% 等于整页适配，放大后允许滚动查看
  const actions = document.createElement("div");
  actions.className = "sync-pdf-actions";
  const zoomOut = barButton("−", "缩小");
  const zoomText = document.createElement("span");
  zoomText.className = "sync-pdf-zoom";
  zoomText.textContent = "100%";
  const zoomIn = barButton("＋", "放大");
  const fit = barButton("适应", "缩放回整页");
  actions.append(zoomOut, zoomText, zoomIn, fit);
  bar.append(label, prev, pageLabel, next, status, actions);

  const canvasWrap = document.createElement("div");
  canvasWrap.className = "sync-pdf-canvas";
  const canvas = document.createElement("canvas");
  canvasWrap.appendChild(canvas);
  // 外层占满右栏用于测量，内层按 PDF 实际宽度收缩并居中
  const stage = document.createElement("div");
  stage.className = "sync-pdf-stage";
  stage.append(bar, canvasWrap);

  // 底部 PDF 页码进度条：拖动直接跳页
  const progressRow = document.createElement("div");
  progressRow.className = "sync-pdf-progress";
  const progressTag = document.createElement("span");
  progressTag.textContent = "PDF";
  const progressInput = document.createElement("input");
  progressInput.type = "range";
  progressInput.min = "1";
  progressInput.max = "1";
  progressInput.value = "1";
  progressInput.disabled = true;
  progressInput.title = "拖动跳页，← / → 翻页";
  const progressText = document.createElement("span");
  progressText.className = "sync-pdf-page";
  progressText.textContent = "—/—";
  progressRow.append(progressTag, progressInput, progressText);

  panel.append(stage, progressRow);
  card.appendChild(panel);

  const control = buildSyncControl();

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
    pdfPath: "",
    offset: 0,
    timeOffset: 0,
    timeOffsetText: control.timeOffsetText,
    pageOffsetText: control.pageOffsetText,
    auto: getSyncAuto(),
    zoom: 1,
    zoomText,
    statProgress: control.statProgress,
    statPage: control.statPage,
    statTime: control.statTime,
    stateText: control.stateText,
    switchButton: control.switchButton,
    progressRow,
    progressInput,
    progressText,
    rendering: false,
    pending: null,
    repaint: false,
    alive: true,
    observer: null,
    resizeTimer: null,
    onTime: () => undefined,
  };
  session.onTime = () => {
    if (session.auto) syncPdfFollow(session);
    refreshSyncStats(session);
  };
  syncPdfSession = session;
  audio.addEventListener("timeupdate", session.onTime);
  audio.addEventListener("seeked", session.onTime);
  audio.addEventListener("loadedmetadata", session.onTime);
  refreshSyncStats(session);

  prev.addEventListener("click", () => flipSyncPdfPage(session, -1));
  next.addEventListener("click", () => flipSyncPdfPage(session, 1));
  progressInput.addEventListener("input", () => {
    goToSyncPdfPage(session, Number(progressInput.value));
  });

  control.switchButton.addEventListener("click", () => {
    session.auto = !session.auto;
    setSyncAuto(session.auto);
    // 重新开启自动跟随时沿用已记住的偏移，不把校准结果清零
    if (session.auto) syncPdfFollow(session);
    refreshSyncStats(session);
  });

  control.timeMinus.addEventListener("click", () => adjustSyncTimeOffset(session, -5));
  control.timePlus.addEventListener("click", () => adjustSyncTimeOffset(session, 5));
  control.pageMinus.addEventListener("click", () => adjustSyncPageOffset(session, -1));
  control.pagePlus.addEventListener("click", () => adjustSyncPageOffset(session, 1));
  control.offsetReset.addEventListener("click", () => {
    session.timeOffset = 0;
    session.offset = 0;
    applySyncOffsets(session);
  });

  const applyZoom = (nextZoom: number): void => {
    const clamped = Math.min(3, Math.max(0.5, nextZoom));
    if (Math.abs(clamped - session.zoom) < 0.001) return;
    session.zoom = clamped;
    zoomText.textContent = `${Math.round(clamped * 100)}%`;
    if (session.rendering) session.repaint = true;
    void paintSyncPdfPage(session);
  };
  zoomOut.addEventListener("click", () => applyZoom(session.zoom - 0.2));
  zoomIn.addEventListener("click", () => applyZoom(session.zoom + 0.2));
  fit.addEventListener("click", () => applyZoom(1));

  const observer = new ResizeObserver(() => {
    if (!session.alive || !session.doc) return;
    if (session.resizeTimer !== null) window.clearTimeout(session.resizeTimer);
    session.resizeTimer = window.setTimeout(() => {
      session.resizeTimer = null;
      if (session.alive) void paintSyncPdfPage(session);
    }, 160);
  });
  // 观察预览区而不是面板本身：收起/展开底部终端、拖动分栏时改的是 host 高度，
  // 面板自身尺寸不会变，只看面板会漏掉这些重排
  observer.observe(panel.closest<HTMLElement>("#binary-host") ?? panel);
  session.observer = observer;

  return invoke<string | null>("find_same_stem_pdf", { path })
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
      // 同步模式需要整页展示 PDF：通知宿主收起底部集成终端
      window.dispatchEvent(new CustomEvent("feditor:sync-pdf-active"));
      // 右侧只留 PDF：把整套媒体控件与同步控制挪到左侧音频栏
      const main = card.querySelector<HTMLElement>(".audio-main");
      if (main) {
        const lyrics = main.querySelector(".media-lyrics");
        main.insertBefore(toolbar, lyrics);
        main.insertBefore(control.box, lyrics);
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

/** 键盘翻页只在同步 PDF 可见时生效；输入框、终端、侧栏里的方向键留给它们自己 */
function canUseSyncPdfShortcut(event: KeyboardEvent): boolean {
  const session = syncPdfSession;
  if (!session || !session.alive || !session.doc || !session.panel.isConnected) return false;
  if (session.panel.hidden) return false;
  // 带修饰键的组合交给系统/应用快捷键，避免抢掉 Cmd+← 之类的操作
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;

  const target = event.target instanceof HTMLElement ? event.target : null;
  if (!target) return true;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return false;
  if (target.isContentEditable) return false;
  if (target.closest("#terminal-panel") || target.closest("#sidebar")) return false;
  return true;
}

// ←/→ 翻页，Home/End 跳到首末页；与进度条、上一页/下一页按钮共用同一套页码逻辑
window.addEventListener(
  "keydown",
  (event) => {
    if (!canUseSyncPdfShortcut(event)) return;
    const session = syncPdfSession;
    if (!session) return;
    if (event.key === "ArrowLeft") flipSyncPdfPage(session, -1);
    else if (event.key === "ArrowRight") flipSyncPdfPage(session, 1);
    else if (event.key === "Home") goToSyncPdfPage(session, 1);
    else if (event.key === "End") goToSyncPdfPage(session, session.doc?.numPages ?? 1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  },
  true,
);
