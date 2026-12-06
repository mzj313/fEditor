import { parseXmind } from "../mindmap";
import { disposeMindmap, renderMindmap } from "../mindmap-view";
import type { BinaryKind } from "../../core/file-kind";
import { renderDocx } from "./docx";
import { renderImage } from "./image";
import { disposeMediaPath, prepareMediaToolbar, renderAudio, renderVideo } from "./media";
import { renderPdf, teardownPdf } from "./pdf";
import { isStale, nextRenderToken, readBinary, statusBlock } from "./shared";
import { disposeSyncPdf } from "./sync-pdf";

/** 切走标签或关闭时调用，释放 pdf.js 的 worker 与画布；音视频继续播放 */
export function disposeBinaryPreview(): void {
  nextRenderToken();
  teardownPdf();
  disposeSyncPdf();
  disposeMindmap();
}

/** 关闭标签时停掉对应音视频，避免关掉页面后还在后台响 */
export function disposeBinaryTab(path: string | null): void {
  disposeMediaPath(path);
}

export async function renderBinaryPreview(
  host: HTMLElement,
  toolbar: HTMLElement,
  path: string,
  kind: BinaryKind,
): Promise<void> {
  const token = nextRenderToken();
  try {
    await renderBinaryPreviewInner(host, toolbar, path, kind, token);
  } catch (error) {
    // 渲染中途抛错时把原因显示出来，避免面板停在半渲染的空白状态
    if (!isStale(token)) {
      statusBlock(host, `预览失败：${String(error)}`, "error");
    }
  }
}

async function renderBinaryPreviewInner(
  host: HTMLElement,
  toolbar: HTMLElement,
  path: string,
  kind: BinaryKind,
  token: number,
): Promise<void> {
  teardownPdf();
  disposeSyncPdf();
  // 上一次音频可能把工具栏挪进了音频栏；先放回原位置，
  // 否则后面的 host.replaceChildren 会把工具栏连同旧卡片一起丢掉
  prepareMediaToolbar(toolbar);
  toolbar.hidden = true;
  toolbar.replaceChildren();

  // 压缩包：结构列表放编辑区，双击条目解出临时文件后复用普通打开流程。
  // 动态引入，只有真正打开压缩包时才加载这段代码。
  if (kind === "archive") {
    const { renderArchivePreview } = await import("../archive-preview");
    if (isStale(token)) return;
    await renderArchivePreview(host, toolbar, path, () => !isStale(token));
    return;
  }

  // 音频不读进内存：交给 asset 协议流式读取，切标签时播放也不会中断
  if (kind === "audio") {
    await renderAudio(host, toolbar, path);
    return;
  }

  // 图片同样交给自定义协议直接解码，避免 base64 把大图放大三分之一
  if (kind === "image") {
    renderImage(host, toolbar, path);
    return;
  }

  // 视频和音频一样走流式协议，服务端按 4 MB 分片返回
  if (kind === "video") {
    renderVideo(host, toolbar, path);
    return;
  }

  // PDF 交给 pdf.js 自己按 Range 请求分片，不必把整个文件 base64 进内存
  if (kind === "pdf") {
    statusBlock(host, "正在加载 PDF…", "loading");
    await renderPdf(host, toolbar, path, token);
    return;
  }

  // docx-preview 需要完整 ArrayBuffer，只能整读
  statusBlock(host, "正在读取文件…", "loading");

  let bytes: Uint8Array;
  try {
    bytes = await readBinary(path);
  } catch (error) {
    if (isStale(token)) return;
    statusBlock(host, `无法打开文件：${String(error)}`, "error");
    return;
  }
  if (isStale(token)) return;

  if (kind === "mind") {
    // XMind 本质是 ZIP：解包 content.json 后转成统一树模型再交给渲染层
    try {
      const root = parseXmind(bytes);
      if (isStale(token)) return;
      host.replaceChildren();
      renderMindmap(host, root);
    } catch (error) {
      if (isStale(token)) return;
      statusBlock(host, `思维导图解析失败：${String(error)}`, "error");
    }
    return;
  }

  await renderDocx(host, bytes, token, path);
}

// 对外 API 保持不变，由 src/binary-preview.ts 门面统一转发
export {
  getActiveAudioPath,
  parkActiveMedia,
  setAutoplay,
  setMediaNavigator,
  setMediaVolume,
  skipMedia,
} from "./media";
export type { PlayMode } from "./media";
