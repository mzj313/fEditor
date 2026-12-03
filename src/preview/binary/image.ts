import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { basename } from "../../core/format";

/** 图片优先走自定义协议；协议被拦截时才退回 base64，体积上限更保守 */
const IMAGE_FALLBACK_LIMIT = 40 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
};

export function renderImage(host: HTMLElement, toolbar: HTMLElement, path: string): void {
  toolbar.hidden = false;

  const stage = document.createElement("div");
  stage.className = "image-stage";
  const image = document.createElement("img");
  image.className = "image-preview";
  image.alt = basename(path);
  const meta = document.createElement("div");
  meta.className = "image-meta";
  meta.textContent = "正在读取图片…";
  stage.append(image, meta);
  host.replaceChildren(stage);

  let naturalWidth = 0;
  let naturalHeight = 0;
  let scale = 1;

  const zoomText = document.createElement("span");
  zoomText.className = "image-zoom";
  zoomText.textContent = "—";

  const applyScale = (next: number): void => {
    if (!naturalWidth) return;
    // 按原始像素换算宽度，反复缩放不会累积误差
    scale = Math.min(4, Math.max(0.05, next));
    image.style.width = `${Math.round(naturalWidth * scale)}px`;
    image.style.height = "auto";
    zoomText.textContent = `${Math.round(scale * 100)}%`;
  };

  const zoomOut = document.createElement("button");
  zoomOut.textContent = "−";
  zoomOut.title = "缩小";
  zoomOut.addEventListener("click", () => applyScale(scale / 1.25));

  const zoomIn = document.createElement("button");
  zoomIn.textContent = "＋";
  zoomIn.title = "放大";
  zoomIn.addEventListener("click", () => applyScale(scale * 1.25));

  const actual = document.createElement("button");
  actual.textContent = "1:1";
  actual.title = "按原始尺寸显示";
  actual.addEventListener("click", () => applyScale(1));

  toolbar.replaceChildren(zoomOut, zoomText, zoomIn, actual);

  image.addEventListener("load", () => {
    naturalWidth = image.naturalWidth;
    naturalHeight = image.naturalHeight;
    // 默认缩放到容器内完整可见，小图保持原尺寸不放大
    const availWidth = Math.max(120, (host.clientWidth || window.innerWidth) - 36);
    const availHeight = Math.max(
      120,
      (host.clientHeight || window.innerHeight - 220) - 36,
    );
    const fit = Math.min(1, availWidth / naturalWidth, availHeight / naturalHeight);
    applyScale(fit);
    meta.textContent = `${naturalWidth} × ${naturalHeight} px`;
  });

  let fellBack = false;
  image.addEventListener("error", () => {
    if (!fellBack) {
      fellBack = true;
      void fallbackToDataUri(image, path, meta);
      return;
    }
    meta.textContent = "无法显示图片：文件可能已损坏，或系统不支持该格式。";
    meta.classList.add("image-error");
  });

  image.src = convertFileSrc(path, "feditor-media");
}

async function fallbackToDataUri(
  image: HTMLImageElement,
  path: string,
  meta: HTMLElement,
): Promise<void> {
  try {
    const base64 = await invoke<string>("read_file_base64", {
      path,
      limit: IMAGE_FALLBACK_LIMIT,
    });
    const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
    image.src = `data:${IMAGE_MIME[ext] ?? "application/octet-stream"};base64,${base64}`;
  } catch {
    meta.textContent = "无法显示图片：读取文件失败，文件可能超过 40 MB。";
    meta.classList.add("image-error");
  }
}
