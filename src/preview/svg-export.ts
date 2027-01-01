//! SVG 预览右键导出菜单。
//!
//! 预览区的默认右键（复制/全选/划词翻译）对图形没有意义，改成导出入口：
//! PNG / JPEG / WebP 由前端把 SVG 矢量图栅格化后写盘，SVG 副本原样保存。
//! 栅格化用 blob URL 加载：页面与 blob 同源，画布不会被污染，toBlob 可用。

import { invoke } from "@tauri-apps/api/core";
import { showContextMenu, type MenuEntry } from "../ui/context-menu";
import { message } from "../ui/dialogs";
import { showTransientStatus } from "../ui/statusbar";
import { activeText } from "../app/session-state";
import type { Tab } from "../core/tab-model";

interface ExportFormat {
  label: string;
  ext: string;
  mime: "image/png" | "image/jpeg" | "image/webp";
}

const RASTER_FORMATS: ExportFormat[] = [
  { label: "导出 PNG", ext: "png", mime: "image/png" },
  { label: "导出 JPEG", ext: "jpg", mime: "image/jpeg" },
  { label: "导出 WebP", ext: "webp", mime: "image/webp" },
];

/** SVG 预览右键菜单：一组导出格式，保存位置由系统保存对话框决定 */
export function showSvgExportMenu(tab: Tab, event: MouseEvent): void {
  const baseName = tab.title.replace(/\.svg$/i, "") || "image";
  const entries: MenuEntry[] = RASTER_FORMATS.map((format) => ({
    type: "item",
    label: format.label,
    action: () => void exportRaster(tab, baseName, format),
  }));
  entries.push({
    type: "item",
    label: "导出 SVG（原图副本）",
    action: () => void exportSvgCopy(tab, baseName),
  });
  showContextMenu(event.clientX, event.clientY, entries);
}

async function exportRaster(tab: Tab, baseName: string, format: ExportFormat): Promise<void> {
  try {
    const text = activeText(tab);
    const blob = await rasterize(text, format.mime);
    const target = await pickExportTarget(`${baseName}.${format.ext}`, format.ext);
    if (!target) return;
    await invoke("write_file_base64", { path: target, base64: await blobToBase64(blob) });
    showTransientStatus(`已导出：${target}`);
  } catch (error) {
    await message(`导出失败：\n${error}`);
  }
}

/** SVG 原样复制一份：文本按 UTF-8 转 base64 后写盘 */
async function exportSvgCopy(tab: Tab, baseName: string): Promise<void> {
  try {
    const target = await pickExportTarget(`${baseName}.svg`, "svg");
    if (!target) return;
    await invoke("write_file_base64", {
      path: target,
      base64: bytesToBase64(new TextEncoder().encode(activeText(tab))),
    });
    showTransientStatus(`已导出：${target}`);
  } catch (error) {
    await message(`导出失败：\n${error}`);
  }
}

/** 保存对话框；取消返回 null 表示放弃导出 */
async function pickExportTarget(defaultName: string, ext: string): Promise<string | null> {
  return invoke<string | null>("pick_save_path", {
    defaultName,
    filterName: `${ext.toUpperCase()} 图片`,
    filterExtensions: [ext],
  });
}

/** 把 SVG 矢量图栅格化成指定位图格式 */
async function rasterize(svgText: string, mime: ExportFormat["mime"]): Promise<Blob> {
  const size = svgIntrinsicSize(svgText);
  // 小图放大 2 倍栅格化更清晰；大图受画布上限约束不再放大
  const scale = Math.max(1, Math.min(2, 4096 / Math.max(size.width, size.height)));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(size.width * scale));
  canvas.height = Math.max(1, Math.round(size.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建画布");

  // JPEG 没有透明通道：先铺白底，避免透明区域导出成黑色
  if (mime === "image/jpeg") {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(await loadSvgImage(svgText), 0, 0, canvas.width, canvas.height);

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, mime, 0.92));
  if (!blob) throw new Error("生成图片失败");
  return blob;
}

/** width/height 缺失时用 viewBox 推断，再不行给一个通用兜底尺寸 */
function svgIntrinsicSize(svgText: string): { width: number; height: number } {
  const svg = new DOMParser().parseFromString(svgText, "image/svg+xml").documentElement;
  const width = Number.parseFloat(svg.getAttribute("width") ?? "");
  const height = Number.parseFloat(svg.getAttribute("height") ?? "");
  if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
    return { width, height };
  }
  const viewBox = (svg.getAttribute("viewBox") ?? "").split(/[\s,]+/).map(Number);
  if (viewBox.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] > 0 && viewBox[3] > 0) {
    return { width: viewBox[2], height: viewBox[3] };
  }
  return { width: 1024, height: 768 };
}

function loadSvgImage(svgText: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(new Blob([svgText], { type: "image/svg+xml" }));
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("SVG 解析失败，可能引用了外部资源"));
    };
    image.src = url;
  });
}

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

/** UTF-8 字节转 base64：btoa 只接受 Latin-1，中文路径/内容要按字节分批展开 */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return btoa(binary);
}
