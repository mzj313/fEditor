/** 无状态的基础工具：路径与大小的展示格式化，所有层都可安全引用 */

export function basename(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

export function normalizePath(path: string): string {
  const unified = path.replace(/\\/g, "/");
  return /^[A-Za-z]:/.test(unified) ? unified.toLowerCase() : unified;
}

/** 文件大小展示：大文件状态栏与翻页条共用 */
export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 KB";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
