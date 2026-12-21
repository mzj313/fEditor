import { invoke } from "@tauri-apps/api/core";
import { showTransientStatus } from "../ui/statusbar";

/** 区域截图：触发自绘圈选窗口（抓屏 → 全屏圈选 → 裁剪 → 剪贴板）。
 * 完成提示统一由 Rust 发 screenshot-result 事件，主窗状态栏展示 */
export async function captureScreenshot(): Promise<void> {
  try {
    await invoke("start_capture");
  } catch (error) {
    const text = String(error);
    showTransientStatus(text.includes("已取消") ? "已取消截图" : `截图失败：${text}`);
  }
}
