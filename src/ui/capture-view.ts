// 截图圈选页：全屏原图上拖拽出选区，确认后把物理像素坐标交给 Rust 裁剪。
// 窗口与主屏物理尺寸一一对应，CSS 坐标乘 devicePixelRatio 即原图坐标。

import { invoke, convertFileSrc } from "@tauri-apps/api/core";

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const shot = document.getElementById("shot") as HTMLImageElement;
const mask = document.getElementById("mask") as HTMLCanvasElement;
const ctx = mask.getContext("2d")!;
const tip = document.getElementById("tip")!;
const sizeLabel = document.getElementById("size-label")!;
const toolbar = document.getElementById("toolbar")!;
const okButton = document.getElementById("ok") as HTMLButtonElement;
const cancelButton = document.getElementById("cancel") as HTMLButtonElement;

let dragging = false;
let startX = 0;
let startY = 0;
/** 当前选区（CSS 像素）；null 表示还没有有效选区 */
let selection: Rect | null = null;

/** 物理像素与 CSS 像素的比例，随显示器缩放变化 */
function dpr(): number {
  return window.devicePixelRatio || 1;
}

function resizeCanvas(): void {
  mask.width = Math.round(window.innerWidth * dpr());
  mask.height = Math.round(window.innerHeight * dpr());
  draw();
}

/** 重绘遮罩：整屏压暗、选区内透出原图、描边与尺寸 */
function draw(): void {
  const scale = dpr();
  ctx.clearRect(0, 0, mask.width, mask.height);
  ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
  ctx.fillRect(0, 0, mask.width, mask.height);
  if (!selection) return;
  // 选区透亮：擦掉暗色层
  ctx.clearRect(
    selection.x * scale,
    selection.y * scale,
    selection.w * scale,
    selection.h * scale,
  );
  ctx.strokeStyle = "rgba(110, 170, 255, 0.9)";
  ctx.lineWidth = 1.5 * scale;
  ctx.strokeRect(
    selection.x * scale,
    selection.y * scale,
    selection.w * scale,
    selection.h * scale,
  );
}

function updateOverlays(): void {
  if (!selection) {
    sizeLabel.style.display = "none";
    toolbar.style.display = "none";
    return;
  }
  const label = `${Math.round(selection.w)} × ${Math.round(selection.h)}`;
  sizeLabel.textContent = label;
  sizeLabel.style.display = "block";
  sizeLabel.style.left = `${selection.x}px`;
  const labelY = selection.y > 26 ? selection.y - 24 : selection.y + selection.h + 6;
  sizeLabel.style.top = `${labelY}px`;

  toolbar.style.display = "flex";
  const barX = Math.min(
    selection.x + selection.w - 130,
    window.innerWidth - 140,
  );
  const barY = selection.y + selection.h + 8;
  toolbar.style.left = `${Math.max(barX, 8)}px`;
  toolbar.style.top = `${barY < window.innerHeight - 40 ? barY : selection.y - 40}px`;
}

function setSelection(rect: Rect | null): void {
  selection = rect;
  draw();
  updateOverlays();
}

function normalize(ax: number, ay: number, bx: number, by: number): Rect {
  return {
    x: Math.min(ax, bx),
    y: Math.min(ay, by),
    w: Math.abs(bx - ax),
    h: Math.abs(by - ay),
  };
}

mask.addEventListener("mousedown", (event) => {
  if (event.button !== 0) return;
  dragging = true;
  startX = event.clientX;
  startY = event.clientY;
  setSelection({ x: startX, y: startY, w: 0, h: 0 });
});

window.addEventListener("mousemove", (event) => {
  if (!dragging) return;
  setSelection(normalize(startX, startY, event.clientX, event.clientY));
});

window.addEventListener("mouseup", (event) => {
  if (!dragging || event.button !== 0) return;
  dragging = false;
  setSelection(normalize(startX, startY, event.clientX, event.clientY));
  // 点了一下没拖：当作取消，不让 1px 选区挡住视野
  if (selection && (selection.w < 4 || selection.h < 4)) {
    setSelection(null);
  }
});

function confirmSelection(): void {
  if (!selection || selection.w < 4 || selection.h < 4) return;
  const scale = dpr();
  void invoke("finish_capture", {
    x: Math.round(selection.x * scale),
    y: Math.round(selection.y * scale),
    width: Math.round(selection.w * scale),
    height: Math.round(selection.h * scale),
  });
}

function cancelSelection(): void {
  void invoke("cancel_capture");
}

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    cancelSelection();
  } else if (event.key === "Enter") {
    event.preventDefault();
    confirmSelection();
  }
});

okButton.addEventListener("click", confirmSelection);
cancelButton.addEventListener("click", cancelSelection);
mask.addEventListener("dblclick", confirmSelection);

// 按钮在 canvas 之上，mousedown 会穿透引发重新框选
[okButton, cancelButton].forEach((button) => {
  button.addEventListener("mousedown", (event) => event.stopPropagation());
});

window.addEventListener("resize", resizeCanvas);

/** 加载后主动取临时截图路径：emit 在 webview 就绪前发会丢，拉取不依赖时序 */
async function loadImage(): Promise<void> {
  try {
    const path = await invoke<string | null>("capture_image_path");
    if (!path) {
      tip.textContent = "截图数据已失效，按 Esc 退出";
      return;
    }
    // 媒体协议直读临时 PNG；参数 t 防止同名缓存
    shot.src = `${convertFileSrc(path, "feditor-media")}?v=${Date.now()}`;
  } catch (error) {
    tip.textContent = `加载截图失败：${String(error)}`;
  }
}

// 加载失败时把原因亮在提示条上，避免只见黑屏无法定位
shot.addEventListener("error", () => {
  tip.classList.remove("hidden");
  tip.textContent = `截图加载失败：${shot.src.slice(0, 80)}…`;
  tip.style.color = "#ff9a9a";
});
shot.addEventListener("load", () => {
  tip.classList.add("hidden");
});

void loadImage();
resizeCanvas();
// 提示条淡出
setTimeout(() => tip.classList.add("hidden"), 3500);
