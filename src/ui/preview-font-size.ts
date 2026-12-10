//! 预览字号：只影响 Markdown / 代码只读预览区的阅读字号。
//! 与编辑器字号（--editor-font-size）彻底解耦——写代码和读文档是两种场景，
//! 调其中之一不会牵动另一侧。偏好同样存 localStorage。
//!
//! 旧版本预览字号是 `编辑器字号 × 0.96`，升级后首次启动按这个乘积接管一次，
//! 避免原本把编辑器调到 18px 以上的用户反而看到更小的正文。

const STORAGE_KEY = "fEditor.previewFontSize";
/** 迁移用：旧版本预览字号由这个键推导，迁移完成后不再读取 */
const LEGACY_EDITOR_KEY = "fEditor.editorFontSize";
const LEGACY_RATIO = 0.96;

export const DEFAULT_PREVIEW_FONT_SIZE = 16;
const MIN_PREVIEW_FONT_SIZE = 12;
const MAX_PREVIEW_FONT_SIZE = 40;

const clamp = (value: number): number =>
  Math.min(MAX_PREVIEW_FONT_SIZE, Math.max(MIN_PREVIEW_FONT_SIZE, value));

/** 半像素对齐：滑块步长 0.5，迁移结果也落到同一网格上 */
const snap = (value: number): number => Math.round(value * 2) / 2;

function readStoredSize(): number {
  const raw = Number.parseFloat(localStorage.getItem(STORAGE_KEY) ?? "");
  if (Number.isFinite(raw)) return clamp(raw);

  // 首次升级：沿用旧的“编辑区字号 × 0.96”，但保底 16px
  const legacyEditor = Number.parseFloat(localStorage.getItem(LEGACY_EDITOR_KEY) ?? "");
  const seeded = Number.isFinite(legacyEditor)
    ? clamp(Math.max(DEFAULT_PREVIEW_FONT_SIZE, snap(legacyEditor * LEGACY_RATIO)))
    : DEFAULT_PREVIEW_FONT_SIZE;
  localStorage.setItem(STORAGE_KEY, String(seeded));
  return seeded;
}

let size = readStoredSize();
const listeners = new Set<() => void>();

function apply(): void {
  document.documentElement.style.setProperty("--preview-font-size", `${size}px`);
}

export function getPreviewFontSize(): number {
  return size;
}

export function changePreviewFontSize(delta: number): void {
  setPreviewFontSize(size + delta);
}

export function setPreviewFontSize(next: number): void {
  const value = clamp(snap(next));
  if (value === size) return;
  size = value;
  localStorage.setItem(STORAGE_KEY, String(size));
  apply();
  for (const fn of listeners) fn();
}

export function resetPreviewFontSize(): void {
  if (size === DEFAULT_PREVIEW_FONT_SIZE) return;
  size = DEFAULT_PREVIEW_FONT_SIZE;
  localStorage.setItem(STORAGE_KEY, String(size));
  apply();
  for (const fn of listeners) fn();
}

export function onPreviewFontSizeChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 应用启动时调用一次，把存储里的字号落到 CSS 变量上（须赶在首帧之前） */
export function initPreviewFontSize(): void {
  apply();
}
