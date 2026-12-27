import { invoke } from "@tauri-apps/api/core";
import { ask } from "../ui/dialogs";
import { showTransientStatus } from "../ui/statusbar";

/** 区域截图：触发自绘圈选窗口（抓屏 → 全屏圈选 → 标注 → 剪贴板）。
 * includeSelf 为 true 时不隐藏主窗，用于截取 fEditor 自身内容。
 * 完成提示统一由 Rust 发 screenshot-result 事件，主窗状态栏展示 */
export async function captureScreenshot(includeSelf = false): Promise<void> {
  try {
    await invoke("start_capture", { includeSelf });
  } catch (error) {
    const text = String(error);
    // macOS 未授权录屏：只禁用截图，其他功能不受影响，这里给出授权入口
    if (text.includes("SCREEN_RECORDING_DENIED")) {
      const choice = await ask(
        "区域截图需要 macOS 的「屏幕录制」权限。授权后请退出并重新打开 fEditor，截图功能才会生效；其他功能不受影响。如果系统设置里开关已打开仍弹窗，请先在列表中用「−」删除 fEditor 再重新授权。",
        [
          { label: "打开系统设置", value: "settings", primary: true },
          { label: "以后再说", value: "cancel" },
        ],
      );
      if (choice === "settings") {
        await invoke("open_screen_recording_settings").catch((err) =>
          showTransientStatus(`打开系统设置失败：${String(err)}`),
        );
      }
      return;
    }
    showTransientStatus(text.includes("已取消") ? "已取消截图" : `截图失败：${text}`);
  }
}
