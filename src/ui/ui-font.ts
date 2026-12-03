//! 界面字号：标签栏、资源管理器、状态栏、提示弹窗等 HTML 界面元素的文字大小。
//! 与编辑器字号（--editor-font-size）互不影响；菜单栏属于系统原生菜单，不在此范围。
//! 偏好存 localStorage，与主题、编辑器字号同一套机制。

const STORAGE_KEY = "fEditor.uiFontSize";
/** 旧版本默认值；升级后把“从未调整过”的 13px 一次性迁移到新默认 */
const LEGACY_DEFAULT_UI_FONT_SIZE = 13;
const MIGRATED_KEY = "fEditor.uiFontSize.migrated";
export const DEFAULT_UI_FONT_SIZE = 14;
const MIN_UI_FONT_SIZE = 10;
const MAX_UI_FONT_SIZE = 16;

let size = readStoredSize();
const listeners = new Set<() => void>();

function readStoredSize(): number {
  let raw = Number.parseFloat(localStorage.getItem(STORAGE_KEY) ?? "");
  // 只迁移一次：老版本里存下的 13 无法区分“默认值”与“用户手选”，
  // 按默认值处理并清掉，之后用户再选 13 就原样保留
  if (localStorage.getItem(MIGRATED_KEY) !== "1") {
    if (raw === LEGACY_DEFAULT_UI_FONT_SIZE) {
      localStorage.removeItem(STORAGE_KEY);
      raw = Number.NaN;
    }
    localStorage.setItem(MIGRATED_KEY, "1");
  }
  if (!Number.isFinite(raw)) return DEFAULT_UI_FONT_SIZE;
  return Math.min(MAX_UI_FONT_SIZE, Math.max(MIN_UI_FONT_SIZE, raw));
}

function apply(): void {
  document.documentElement.style.setProperty("--ui-font-size", `${size}px`);
}

export function getUiFontSize(): number {
  return size;
}

export function setUiFontSize(next: number): void {
  const value = Math.min(MAX_UI_FONT_SIZE, Math.max(MIN_UI_FONT_SIZE, next));
  if (value === size) return;
  size = value;
  localStorage.setItem(STORAGE_KEY, String(size));
  apply();
  for (const fn of listeners) fn();
}

export function resetUiFontSize(): void {
  if (size === DEFAULT_UI_FONT_SIZE) return;
  size = DEFAULT_UI_FONT_SIZE;
  localStorage.removeItem(STORAGE_KEY);
  apply();
  for (const fn of listeners) fn();
}

export function onUiFontSizeChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** 启动时调用一次，赶在首帧之前把存储里的字号落到 CSS 变量上 */
export function initUiFont(): void {
  apply();
}
