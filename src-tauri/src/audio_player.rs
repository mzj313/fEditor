//! 音视频同步播放器：独立窗口，音频进度驱动 PDF 翻页
//! 页面是 src/pages/audio-player.html，文件由窗口内自行选择，与编辑器标签互不影响

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

const LABEL: &str = "audio-player";
const WIDTH: f64 = 1200.0;
const HEIGHT: f64 = 800.0;
const MIN_WIDTH: f64 = 900.0;
const MIN_HEIGHT: f64 = 600.0;

/// 打开播放器窗口；已存在时只前置，不重复创建
/// 必须是 async：窗口创建与 show/set_focus 需要事件循环响应，同步命令会阻塞主线程
#[tauri::command]
pub async fn open_audio_player(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.unminimize();
        window.show().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
        return Ok(());
    }

    WebviewWindowBuilder::new(
        &app,
        LABEL,
        WebviewUrl::App("src/pages/audio-player.html".into()),
    )
    .title("音视频同步播放器")
    .inner_size(WIDTH, HEIGHT)
    .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
    // 默认的原生拖放处理会拦掉页面里的 HTML5 拖拽事件，
    // 播放器要支持把音频/PDF 直接拖进窗口
    .disable_drag_drop_handler()
    .build()
    .map_err(|error| error.to_string())?;
    Ok(())
}
