import { invoke } from "@tauri-apps/api/core";

/** PDF / Word 通常比文本大得多，单独放宽到 100 MB */
export const BINARY_LIMIT = 100 * 1024 * 1024;

export interface PdfDocument {
  numPages: number;
  getPage(page: number): Promise<PdfPage>;
}

export interface PdfPage {
  getViewport(params: { scale: number }): { width: number; height: number };
  render(params: {
    canvasContext: CanvasRenderingContext2D;
    canvas: HTMLCanvasElement;
    viewport: unknown;
  }): {
    promise: Promise<void>;
  };
}

/** pdf.js v6 起 PDFDocumentProxy 不再有 destroy()，释放要走 getDocument 返回的任务 */
export interface PdfLoadingTask {
  destroy(): Promise<void>;
}

/** 每次渲染自增，异步结果回来时用来判断标签是否已经切走 */
let renderToken = 0;

export function nextRenderToken(): number {
  renderToken += 1;
  return renderToken;
}

export function currentRenderToken(): number {
  return renderToken;
}

/** 异步回调里判断自己是否已经过期；过期结果直接丢弃 */
export function isStale(token: number): boolean {
  return token !== renderToken;
}

/** base64 字符串按 8 KB 一批还原成字节，避免大文件一次性展开导致栈溢出 */
export function decodeBase64(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 8192) {
    const end = Math.min(i + 8192, binary.length);
    for (let j = i; j < end; j += 1) bytes[j] = binary.charCodeAt(j);
  }
  return bytes;
}

export async function readBinary(path: string): Promise<Uint8Array<ArrayBuffer>> {
  const base64 = await invoke<string>("read_file_base64", {
    path,
    limit: BINARY_LIMIT,
  });
  return decodeBase64(base64);
}

export function statusBlock(
  host: HTMLElement,
  text: string,
  kind: "loading" | "error",
): void {
  const box = document.createElement("div");
  box.className = `binary-${kind}`;
  box.textContent = text;
  host.replaceChildren(box);
}

/** 统一路径比较口径：不同来源的路径斜杠与大小写可能不一致 */
export function samePath(a: string, b: string): boolean {
  return (
    a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase()
  );
}
