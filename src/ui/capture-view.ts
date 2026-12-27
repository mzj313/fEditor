// 截图圈选页：全屏原图上拖拽出选区，选中后可在选区内标注
// （矩形 / 椭圆 / 箭头 / 画笔 / 文字），确认时把选区与标注按物理像素
// 合成为 PNG 交给 Rust 写剪贴板。窗口与主屏物理尺寸一一对应，
// CSS 坐标乘 devicePixelRatio 即原图坐标。

import { invoke } from "@tauri-apps/api/core";

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Point {
  x: number;
  y: number;
}

/** 选择模式下只框选；其余为标注工具 */
type Tool = "select" | "rect" | "ellipse" | "arrow" | "pen" | "text";

/** 一条标注：几何按 CSS 像素记录，导出时按比例重放，矢量缩放不会糊 */
interface Annotation {
  tool: Exclude<Tool, "select">;
  color: string;
  /** 线宽；文字标注用它推导字号 */
  width: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** 画笔轨迹；其他工具不使用 */
  points?: Point[];
  /** 文字内容与字号 */
  text?: string;
  size?: number;
}

const shot = document.getElementById("shot") as HTMLImageElement;
const mask = document.getElementById("mask") as HTMLCanvasElement;
const maskCtx = mask.getContext("2d")!;
const annotationCanvas = document.getElementById("annotations") as HTMLCanvasElement;
const annCtx = annotationCanvas.getContext("2d")!;
const tip = document.getElementById("tip")!;
const sizeLabel = document.getElementById("size-label")!;
const tools = document.getElementById("tools")!;
const okButton = document.getElementById("ok") as HTMLButtonElement;
const cancelButton = document.getElementById("cancel") as HTMLButtonElement;
const undoButton = document.getElementById("undo") as HTMLButtonElement;
const textInput = document.getElementById("text-input") as HTMLInputElement;

let dragging = false;
/** 选择模式下已按下但还没拖动：松手时保留原选区，支持双击复制 */
let pendingSelect = false;
let startX = 0;
let startY = 0;
/** 当前选区（CSS 像素）；null 表示还没有有效选区 */
let selection: Rect | null = null;
/** 正在拖动绘制的标注；null 表示当前不是绘制操作 */
let drawing: Annotation | null = null;
let activeTool: Tool = "select";
let color = "#ff3b30";
let lineWidth = 4;
let annotations: Annotation[] = [];
/** 文字输入草稿；非 null 时 Enter / Esc 只能交给输入框 */
let textDraft: { x: number; y: number; color: string; width: number; size: number } | null = null;

/** 选区把手方向：四边 + 四角 */
type ResizeDir = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
/** 当前拖拽意图：重选 / 调整大小 / 整体移动 / 绘制 */
let dragMode: "select" | "resize" | "move" | "draw" | null = null;
let resizeDir: ResizeDir = "se";
/** 拖拽开始时的选区快照；调整大小与移动都以它为基准，避免逐帧累积误差 */
let baseSelection: Rect | null = null;
/** 选区最小边长（CSS 像素），太小就无法再拖动把手 */
const MIN_SIZE = 8;
/** 边缘/角把手的热区与视觉半边长 */
const HANDLE_RADIUS = 4;
const HANDLE_HIT = 6;

/** 物理像素与 CSS 像素的比例，随显示器缩放变化 */
function dpr(): number {
  return window.devicePixelRatio || 1;
}

/** 文字字号跟随线宽档位：细 16 / 中 24 / 粗 32 */
function textSize(): number {
  return lineWidth * 4 + 8;
}

function resizeCanvases(): void {
  const scale = dpr();
  const width = Math.round(window.innerWidth * scale);
  const height = Math.round(window.innerHeight * scale);
  for (const canvas of [mask, annotationCanvas]) {
    canvas.width = width;
    canvas.height = height;
  }
  draw();
  drawAnnotations();
  updateTools();
}

/** 重绘遮罩：整屏压暗、选区内透出原图、描边与尺寸 */
function draw(): void {
  const scale = dpr();
  maskCtx.setTransform(1, 0, 0, 1, 0, 0);
  maskCtx.clearRect(0, 0, mask.width, mask.height);
  maskCtx.fillStyle = "rgba(0, 0, 0, 0.35)";
  maskCtx.fillRect(0, 0, mask.width, mask.height);
  if (!selection) return;
  // 选区透亮：擦掉暗色层
  maskCtx.clearRect(
    selection.x * scale,
    selection.y * scale,
    selection.w * scale,
    selection.h * scale,
  );
  maskCtx.strokeStyle = "rgba(110, 170, 255, 0.9)";
  maskCtx.lineWidth = 1.5 * scale;
  maskCtx.strokeRect(
    selection.x * scale,
    selection.y * scale,
    selection.w * scale,
    selection.h * scale,
  );
  // 四角与四边的调整把手；选区太小时不画，避免糊成一片
  if (selection.w >= 24 && selection.h >= 24) {
    const half = HANDLE_RADIUS * scale;
    maskCtx.fillStyle = "#ffffff";
    maskCtx.strokeStyle = "rgba(20, 20, 20, 0.65)";
    maskCtx.lineWidth = scale;
    for (const point of handlePoints(selection)) {
      const hx = point.x * scale - half;
      const hy = point.y * scale - half;
      maskCtx.fillRect(hx, hy, half * 2, half * 2);
      maskCtx.strokeRect(hx, hy, half * 2, half * 2);
    }
  }
}

/** 八个调整把手的坐标与方向：四角在前、四边在后，命中判定按同一顺序 */
function handlePoints(sel: Rect): Array<{ x: number; y: number; dir: ResizeDir }> {
  const midX = sel.x + sel.w / 2;
  const midY = sel.y + sel.h / 2;
  const right = sel.x + sel.w;
  const bottom = sel.y + sel.h;
  return [
    { x: sel.x, y: sel.y, dir: "nw" },
    { x: right, y: sel.y, dir: "ne" },
    { x: right, y: bottom, dir: "se" },
    { x: sel.x, y: bottom, dir: "sw" },
    { x: midX, y: sel.y, dir: "n" },
    { x: right, y: midY, dir: "e" },
    { x: midX, y: bottom, dir: "s" },
    { x: sel.x, y: midY, dir: "w" },
  ];
}

/** 绘制一条标注；坐标均为 CSS 像素，调用方负责设置好缩放变换 */
function paint(ctx: CanvasRenderingContext2D, item: Annotation): void {
  ctx.strokeStyle = item.color;
  ctx.fillStyle = item.color;
  ctx.lineWidth = item.width;

  if (item.tool === "text") {
    const size = item.size ?? textSize();
    ctx.font = `${size}px "PingFang SC", "Microsoft YaHei", system-ui, sans-serif`;
    ctx.textBaseline = "top";
    ctx.fillText(item.text ?? "", item.x1, item.y1);
    return;
  }

  if (item.tool === "pen") {
    const points = item.points ?? [];
    if (points.length === 0) return;
    // 轻点也要留下一个圆点，否则看起来像没反应
    if (points.length === 1) {
      ctx.beginPath();
      ctx.arc(points[0].x, points[0].y, item.width / 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let index = 1; index < points.length; index += 1) {
      ctx.lineTo(points[index].x, points[index].y);
    }
    ctx.stroke();
    return;
  }

  const left = Math.min(item.x1, item.x2);
  const top = Math.min(item.y1, item.y2);
  const width = Math.abs(item.x2 - item.x1);
  const height = Math.abs(item.y2 - item.y1);

  if (item.tool === "rect") {
    ctx.strokeRect(left, top, width, height);
    return;
  }

  if (item.tool === "ellipse") {
    ctx.beginPath();
    ctx.ellipse(left + width / 2, top + height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
    return;
  }

  // 箭头：主线 + 实心头部，头部大小随线宽变化
  const angle = Math.atan2(item.y2 - item.y1, item.x2 - item.x1);
  const head = Math.max(12, item.width * 4);
  ctx.beginPath();
  ctx.moveTo(item.x1, item.y1);
  ctx.lineTo(item.x2, item.y2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(item.x2, item.y2);
  ctx.lineTo(
    item.x2 - head * Math.cos(angle - Math.PI / 7),
    item.y2 - head * Math.sin(angle - Math.PI / 7),
  );
  ctx.lineTo(
    item.x2 - head * Math.cos(angle + Math.PI / 7),
    item.y2 - head * Math.sin(angle + Math.PI / 7),
  );
  ctx.closePath();
  ctx.fill();
}

/** 标注层重绘：裁剪到选区内，画到选区外的部分不显示也不导出 */
function drawAnnotations(): void {
  const scale = dpr();
  annCtx.setTransform(1, 0, 0, 1, 0, 0);
  annCtx.clearRect(0, 0, annotationCanvas.width, annotationCanvas.height);
  if (!selection) return;
  annCtx.save();
  annCtx.beginPath();
  annCtx.rect(
    selection.x * scale,
    selection.y * scale,
    selection.w * scale,
    selection.h * scale,
  );
  annCtx.clip();
  annCtx.setTransform(scale, 0, 0, scale, 0, 0);
  annCtx.lineCap = "round";
  annCtx.lineJoin = "round";
  for (const item of annotations) paint(annCtx, item);
  annCtx.restore();
}

/** 画笔拖动时每帧最多重绘一次，避免高频 mousemove 拖慢整屏画布 */
let redrawPending = false;
function scheduleAnnotationsDraw(): void {
  if (redrawPending) return;
  redrawPending = true;
  requestAnimationFrame(() => {
    redrawPending = false;
    drawAnnotations();
  });
}

/** 工具条与尺寸标签都依附选区定位；空间不足时翻到选区上方 */
function updateTools(): void {
  if (!selection) {
    sizeLabel.style.display = "none";
    tools.style.display = "none";
    return;
  }
  sizeLabel.textContent = `${Math.round(selection.w)} × ${Math.round(selection.h)}`;
  sizeLabel.style.display = "block";
  sizeLabel.style.left = `${selection.x}px`;
  const labelY = selection.y > 26 ? selection.y - 24 : selection.y + selection.h + 6;
  sizeLabel.style.top = `${labelY}px`;

  tools.style.display = "flex";
  // 先显示再量尺寸：换行后的实际宽高决定最终位置
  const bar = tools.getBoundingClientRect();
  const left = Math.min(
    Math.max(8, selection.x),
    Math.max(8, window.innerWidth - bar.width - 8),
  );
  let top = selection.y + selection.h + 8;
  if (top + bar.height > window.innerHeight - 8) {
    top = Math.max(8, selection.y - bar.height - 8);
  }
  tools.style.left = `${left}px`;
  tools.style.top = `${top}px`;
}

function setSelection(rect: Rect | null): void {
  selection = rect;
  draw();
  drawAnnotations();
  updateTools();
}

function normalize(ax: number, ay: number, bx: number, by: number): Rect {
  return {
    x: Math.min(ax, bx),
    y: Math.min(ay, by),
    w: Math.abs(bx - ax),
    h: Math.abs(by - ay),
  };
}

function insideSelection(x: number, y: number): boolean {
  if (!selection) return false;
  return (
    x >= selection.x &&
    x <= selection.x + selection.w &&
    y >= selection.y &&
    y <= selection.y + selection.h
  );
}

/** 命中判定：先看八个把手，再看内部；与绘制的把手顺序保持一致 */
function hitTest(x: number, y: number): ResizeDir | "inside" | null {
  if (!selection) return null;
  if (selection.w >= 24 && selection.h >= 24) {
    for (const point of handlePoints(selection)) {
      if (
        Math.abs(x - point.x) <= HANDLE_HIT &&
        Math.abs(y - point.y) <= HANDLE_HIT
      ) {
        return point.dir;
      }
    }
  }
  // 小选区没有把手，改用四边热区兜底
  const nearLeft = Math.abs(x - selection.x) <= HANDLE_HIT;
  const nearRight = Math.abs(x - (selection.x + selection.w)) <= HANDLE_HIT;
  const nearTop = Math.abs(y - selection.y) <= HANDLE_HIT;
  const nearBottom = Math.abs(y - (selection.y + selection.h)) <= HANDLE_HIT;
  const inX = x >= selection.x - HANDLE_HIT && x <= selection.x + selection.w + HANDLE_HIT;
  const inY = y >= selection.y - HANDLE_HIT && y <= selection.y + selection.h + HANDLE_HIT;
  if (inX && inY) {
    if (nearLeft && nearTop) return "nw";
    if (nearRight && nearTop) return "ne";
    if (nearRight && nearBottom) return "se";
    if (nearLeft && nearBottom) return "sw";
    if (nearTop) return "n";
    if (nearBottom) return "s";
    if (nearLeft) return "w";
    if (nearRight) return "e";
  }
  if (insideSelection(x, y)) return "inside";
  return null;
}

const RESIZE_CURSORS: Record<ResizeDir, string> = {
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  nw: "nwse-resize",
  se: "nwse-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
};

/** 按命中结果切换光标：把手给缩放箭头，选区内部在选择模式下可移动 */
function applyCursor(spot: ResizeDir | "inside" | null): void {
  if (spot && spot !== "inside") {
    mask.style.cursor = RESIZE_CURSORS[spot];
    return;
  }
  if (spot === "inside" && activeTool === "select") {
    mask.style.cursor = "move";
    return;
  }
  mask.style.cursor = activeTool === "text" ? "text" : "crosshair";
}

/** 以拖拽开始时的选区为基准计算新矩形，最小尺寸与窗口边界都在这里收口 */
function resizeRect(base: Rect, dir: ResizeDir, x: number, y: number): Rect {
  let left = base.x;
  let top = base.y;
  let right = base.x + base.w;
  let bottom = base.y + base.h;
  if (dir.includes("w")) left = Math.min(x, right - MIN_SIZE);
  if (dir.includes("e")) right = Math.max(x, left + MIN_SIZE);
  if (dir.includes("n")) top = Math.min(y, bottom - MIN_SIZE);
  if (dir.includes("s")) bottom = Math.max(y, top + MIN_SIZE);

  left = Math.max(0, Math.min(left, window.innerWidth - MIN_SIZE));
  right = Math.min(window.innerWidth, Math.max(right, left + MIN_SIZE));
  top = Math.max(0, Math.min(top, window.innerHeight - MIN_SIZE));
  bottom = Math.min(window.innerHeight, Math.max(bottom, top + MIN_SIZE));

  return { x: left, y: top, w: right - left, h: bottom - top };
}

/** 整体移动选区时标注跟着走：文字/图形坐标与画笔轨迹都要平移 */
function translateAnnotations(dx: number, dy: number): void {
  if (dx === 0 && dy === 0) return;
  for (const item of annotations) {
    item.x1 += dx;
    item.y1 += dy;
    item.x2 += dx;
    item.y2 += dy;
    if (item.points) {
      for (const point of item.points) {
        point.x += dx;
        point.y += dy;
      }
    }
  }
  drawAnnotations();
}

/* ---- 文字标注 ---- */

function openTextEditor(x: number, y: number): void {
  const size = textSize();
  textDraft = { x, y, color, width: lineWidth, size };
  textInput.value = "";
  textInput.style.display = "block";
  textInput.style.left = `${x}px`;
  textInput.style.top = `${y}px`;
  textInput.style.fontSize = `${size}px`;
  textInput.style.lineHeight = `${Math.round(size * 1.3)}px`;
  textInput.style.height = `${Math.round(size * 1.4)}px`;
  textInput.style.width = `${Math.max(140, Math.round(size * 6))}px`;
  textInput.style.color = color;
  textInput.focus();
}

/** 提交文字草稿；空内容直接丢弃，不产生标注 */
function commitText(): void {
  const draft = textDraft;
  textDraft = null;
  const text = textInput.value.trim();
  textInput.value = "";
  textInput.style.display = "none";
  // 收起输入框后把焦点还给页面，快捷键（Enter / Esc / Ctrl+Z）才能继续用
  textInput.blur();
  if (!draft || !text) return;
  annotations.push({
    tool: "text",
    color: draft.color,
    width: draft.width,
    size: draft.size,
    x1: draft.x,
    y1: draft.y,
    x2: draft.x,
    y2: draft.y,
    text,
  });
  drawAnnotations();
}

function cancelText(): void {
  textDraft = null;
  textInput.value = "";
  textInput.style.display = "none";
  textInput.blur();
}

/* ---- 撤销 ---- */

function undoAnnotation(): void {
  if (textDraft) {
    cancelText();
    return;
  }
  if (annotations.length === 0) return;
  annotations.pop();
  drawAnnotations();
}

/* ---- 指针交互 ---- */

mask.addEventListener("mousedown", (event) => {
  if (event.button !== 0) return;
  // 文字还没提交时先落字，避免点一下就把输入内容丢掉
  if (textDraft) commitText();
  const x = event.clientX;
  const y = event.clientY;
  const hit = hitTest(x, y);

  // 选择工具下双击选区内部：直接复制，不动已有标注（把手不参与）
  if (activeTool === "select" && event.detail >= 2 && hit === "inside") {
    void confirmSelection();
    return;
  }

  startX = x;
  startY = y;
  pendingSelect = false;

  // 边缘与角：任何工具模式下都优先调整大小，避免打断绘制时误重选
  if (hit && hit !== "inside" && selection) {
    dragging = true;
    drawing = null;
    dragMode = "resize";
    resizeDir = hit;
    baseSelection = { ...selection };
    return;
  }

  if (selection && hit === "inside") {
    if (activeTool === "text") {
      openTextEditor(x, y);
      return;
    }
    // 选择模式下在选区内部拖动：整体移动选区，标注跟着走
    if (activeTool === "select") {
      dragging = true;
      drawing = null;
      dragMode = "move";
      baseSelection = { ...selection };
      return;
    }
  } else {
    // 选择工具、还没有选区，或点在选区外：等拖动后重选，旧标注随之清空
    dragging = true;
    drawing = null;
    dragMode = "select";
    pendingSelect = true;
    return;
  }

  const item: Annotation = {
    tool: activeTool,
    color,
    width: lineWidth,
    x1: x,
    y1: y,
    x2: x,
    y2: y,
  };
  if (activeTool === "pen") item.points = [{ x, y }];
  annotations.push(item);
  drawing = item;
  dragging = true;
  dragMode = "draw";
  drawAnnotations();
});

window.addEventListener("mousemove", (event) => {
  if (!dragging) {
    // 悬停时提示哪里能拖：把手显示缩放光标，选区内部在选择模式下显示移动光标
    applyCursor(hitTest(event.clientX, event.clientY));
    return;
  }

  if (dragMode === "resize" && baseSelection) {
    setSelection(resizeRect(baseSelection, resizeDir, event.clientX, event.clientY));
    return;
  }

  if (dragMode === "move" && baseSelection && selection) {
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    // 先按窗口边界收敛整体位置，再把实际位移同步到标注上
    const nextX = Math.max(
      0,
      Math.min(baseSelection.x + dx, window.innerWidth - baseSelection.w),
    );
    const nextY = Math.max(
      0,
      Math.min(baseSelection.y + dy, window.innerHeight - baseSelection.h),
    );
    const shiftX = nextX - selection.x;
    const shiftY = nextY - selection.y;
    if (shiftX !== 0 || shiftY !== 0) translateAnnotations(shiftX, shiftY);
    setSelection({ x: nextX, y: nextY, w: baseSelection.w, h: baseSelection.h });
    return;
  }

  if (drawing) {
    if (drawing.tool === "pen") {
      drawing.points?.push({ x: event.clientX, y: event.clientY });
    } else {
      drawing.x2 = event.clientX;
      drawing.y2 = event.clientY;
    }
    scheduleAnnotationsDraw();
    return;
  }

  // 选择模式：拖动超过 3px 才开始重选，之后每次移动都要实时刷新选区
  if (pendingSelect) {
    if (Math.abs(event.clientX - startX) + Math.abs(event.clientY - startY) <= 3) return;
    pendingSelect = false;
    annotations = [];
  }
  setSelection(normalize(startX, startY, event.clientX, event.clientY));
});

window.addEventListener("mouseup", (event) => {
  if (!dragging || event.button !== 0) return;
  dragging = false;

  if (dragMode === "resize" || dragMode === "move") {
    dragMode = null;
    baseSelection = null;
    return;
  }

  if (dragMode === "draw") {
    const item = drawing;
    drawing = null;
    dragMode = null;
    if (!item) return;
    // 非画笔的图形小到看不见时丢弃，避免轻点留下一个点
    if (
      item.tool !== "pen" &&
      Math.abs(item.x2 - item.x1) < 3 &&
      Math.abs(item.y2 - item.y1) < 3
    ) {
      annotations = annotations.filter((one) => one !== item);
    }
    drawAnnotations();
    return;
  }

  dragMode = null;
  if (pendingSelect) {
    pendingSelect = false;
    return;
  }

  setSelection(normalize(startX, startY, event.clientX, event.clientY));
  // 点了一下没拖：当作取消选区，不让 1px 选区挡住视野
  if (selection && (selection.w < 4 || selection.h < 4)) {
    setSelection(null);
  }
});

/* ---- 工具条状态 ---- */

function syncToolbarState(): void {
  tools.querySelectorAll<HTMLButtonElement>(".tool").forEach((button) => {
    button.classList.toggle("active", button.dataset.tool === activeTool);
  });
  tools.querySelectorAll<HTMLButtonElement>(".swatch").forEach((button) => {
    button.classList.toggle("active", button.dataset.color === color);
  });
  tools.querySelectorAll<HTMLButtonElement>(".width").forEach((button) => {
    button.classList.toggle("active", Number(button.dataset.width) === lineWidth);
  });
  // 光标跟着工具变化；鼠标在把手上时下一次 mousemove 会换成缩放箭头
  applyCursor(null);
}

tools.querySelectorAll<HTMLButtonElement>(".tool").forEach((button) => {
  button.addEventListener("click", () => {
    const next = (button.dataset.tool as Tool | undefined) ?? "select";
    // 再点一次当前工具回到选择模式，方便重新框选
    activeTool = activeTool === next ? "select" : next;
    syncToolbarState();
  });
});

tools.querySelectorAll<HTMLButtonElement>(".swatch").forEach((button) => {
  button.addEventListener("click", () => {
    color = button.dataset.color ?? color;
    syncToolbarState();
  });
});

tools.querySelectorAll<HTMLButtonElement>(".width").forEach((button) => {
  button.addEventListener("click", () => {
    lineWidth = Number(button.dataset.width) || lineWidth;
    syncToolbarState();
  });
});

// 工具条上的操作不改动选区；mousedown 阻止默认行为避免文字输入框失焦
tools.addEventListener("mousedown", (event) => {
  event.preventDefault();
  // 点工具、颜色或线宽时先把正在输入的文字落成标注；撤销按钮自己处理草稿
  if (textDraft && !(event.target as HTMLElement).closest("#undo")) commitText();
});

undoButton.addEventListener("click", undoAnnotation);
okButton.addEventListener("click", () => void confirmSelection());
cancelButton.addEventListener("click", cancelSelection);

/** 文字输入：Enter 提交、Esc 放弃；输入法组字中的 Enter 属于选词，不能提交 */
textInput.addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  if (event.key === "Enter") {
    event.preventDefault();
    event.stopPropagation();
    commitText();
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    cancelText();
  }
});

textInput.addEventListener("blur", () => commitText());

/* ---- 导出 ---- */

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** 把选区原图与标注合成为 PNG（物理像素），返回不含前缀的 base64 */
async function composePng(): Promise<string> {
  if (!selection) throw new Error("还没有选区");
  const current = selection;
  // 原图自然尺寸与窗口 CSS 尺寸的比例；Retina 屏通常是 2
  const ratioX = (shot.naturalWidth || window.innerWidth * dpr()) / window.innerWidth;
  const ratioY = (shot.naturalHeight || window.innerHeight * dpr()) / window.innerHeight;
  const sourceX = current.x * ratioX;
  const sourceY = current.y * ratioY;
  const outWidth = Math.max(1, Math.round(current.w * ratioX));
  const outHeight = Math.max(1, Math.round(current.h * ratioY));

  const out = document.createElement("canvas");
  out.width = outWidth;
  out.height = outHeight;
  const ctx = out.getContext("2d");
  if (!ctx) throw new Error("无法创建画布");

  // 原图按 1:1 物理像素裁剪，避免 Retina 屏下缩放失真
  ctx.drawImage(
    shot,
    sourceX,
    sourceY,
    current.w * ratioX,
    current.h * ratioY,
    0,
    0,
    outWidth,
    outHeight,
  );

  // 标注按 CSS 坐标记录：整体缩放到物理像素并平移到选区原点
  const scaleX = outWidth / current.w;
  const scaleY = outHeight / current.h;
  ctx.setTransform(scaleX, 0, 0, scaleY, -current.x * scaleX, -current.y * scaleY);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const item of annotations) paint(ctx, item);

  const blob = await new Promise<Blob | null>((resolve) => out.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("生成图片失败");
  return blobToBase64(blob);
}

async function confirmSelection(): Promise<void> {
  if (textDraft) commitText();
  if (!selection || selection.w < 4 || selection.h < 4) return;
  try {
    const pngBase64 = await composePng();
    await invoke("finish_capture", { pngBase64 });
  } catch (error) {
    tip.classList.remove("hidden");
    tip.textContent = `截图失败：${String(error)}`;
    tip.style.color = "#ff9a9a";
  }
}

function cancelSelection(): void {
  void invoke("cancel_capture");
}

/* ---- 键盘 ---- */

window.addEventListener("keydown", (event) => {
  // 文字输入期间按键交给输入框，避免 Enter 直接把截图复制走
  if (textDraft) return;
  if (event.key === "Escape") {
    event.preventDefault();
    cancelSelection();
  } else if (event.key === "Enter") {
    event.preventDefault();
    void confirmSelection();
  } else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
    event.preventDefault();
    undoAnnotation();
  }
});

window.addEventListener("resize", resizeCanvases);

/** 加载后主动取临时截图路径：emit 在 webview 就绪前发会丢，拉取不依赖时序 */
async function loadImage(): Promise<void> {
  try {
    const path = await invoke<string | null>("capture_image_path");
    if (!path) {
      tip.textContent = "截图数据已失效，按 Esc 退出";
      return;
    }
    // 走 IPC 读成 data URL：媒体协议与页面不同源，直接画进 canvas 会污染画布，
    // 导出时 toBlob 会报 SecurityError；data URL 与页面同源，可正常导出。
    const base64 = await invoke<string>("read_file_base64", {
      path,
      limit: 200 * 1024 * 1024,
    });
    shot.src = `data:image/png;base64,${base64}`;
  } catch (error) {
    tip.textContent = `加载截图失败：${String(error)}`;
  }
}

// 加载失败时把原因亮在提示条上，避免只见黑屏无法定位
shot.addEventListener("error", () => {
  tip.classList.remove("hidden");
  tip.textContent = "截图加载失败，按 Esc 退出后可重试";
  tip.style.color = "#ff9a9a";
});
shot.addEventListener("load", () => {
  tip.classList.add("hidden");
});

void loadImage();
syncToolbarState();
resizeCanvases();
// 提示条淡出
setTimeout(() => tip.classList.add("hidden"), 3500);
