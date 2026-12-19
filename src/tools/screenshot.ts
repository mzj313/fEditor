import { invoke } from "@tauri-apps/api/core";
import { showTransientStatus } from "../ui/statusbar";

interface ScreenshotResult {
  /** 用户选择的保存路径；取消保存时为空 */
  path: string | null;
  /** 是否已复制到剪贴板 */
  copied: boolean;
}

/** 默认文件名带本地时间，避免保存对话框里连续覆盖 */
function defaultName(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `截图-${date}-${time}.png`;
}

export async function captureScreenshot(): Promise<void> {
  try {
    const result = await invoke<ScreenshotResult>("capture_screenshot", {
      defaultName: defaultName(),
    });
    if (result.path) {
      showTransientStatus(`截图已保存并复制到剪贴板：${result.path}`);
    } else if (result.copied) {
      showTransientStatus("截图已复制到剪贴板");
    }
  } catch (error) {
    const text = String(error);
    showTransientStatus(text.includes("已取消") ? "已取消截图" : `截图失败：${text}`);
  }
}
