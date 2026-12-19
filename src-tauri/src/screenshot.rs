// 区域截图：macOS 走系统 screencapture 的框选界面，Windows 走系统截图面板。
// 截完统一复制到剪贴板，再弹保存对话框让用户决定存到哪里。

use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::Manager;

#[derive(serde::Serialize)]
pub struct ScreenshotResult {
    /// 用户选择的保存路径；取消保存时为空
    path: Option<String>,
    /// 是否已复制到剪贴板
    copied: bool,
}

/// 截图完成后把 PNG 放进系统剪贴板，方便直接粘贴
fn copy_image_to_clipboard(path: &Path) -> Result<(), String> {
    let image = image::open(path)
        .map_err(|error| format!("读取截图失败：{error}"))?
        .into_rgba8();
    let (width, height) = image.dimensions();
    let mut clipboard = arboard::Clipboard::new().map_err(|error| error.to_string())?;
    clipboard
        .set_image(arboard::ImageData {
            width: width as usize,
            height: height as usize,
            bytes: image.into_raw().into(),
        })
        .map_err(|error| error.to_string())
}

/// 临时文件路径：进程号 + 纳秒时间戳，避免并发截图互相覆盖
fn temp_path() -> PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!("feditor-shot-{stamp}.png"))
}

#[cfg(target_os = "macos")]
fn platform_capture() -> Result<PathBuf, String> {
    let path = temp_path();
    // -i 交互框选，-x 静音，-t png 指定格式；用户按 Esc 取消时返回非零
    let status = std::process::Command::new("/usr/sbin/screencapture")
        .args(["-i", "-x", "-t", "png"])
        .arg(&path)
        .status()
        .map_err(|error| format!("无法启动截图工具：{error}"))?;
    if !status.success() || !path.exists() {
        return Err("已取消截图".into());
    }
    Ok(path)
}

#[cfg(windows)]
fn save_clipboard_image(path: &Path) -> Result<(), String> {
    let mut clipboard = arboard::Clipboard::new().map_err(|error| error.to_string())?;
    let image = clipboard.get_image().map_err(|error| error.to_string())?;
    let buffer = image::RgbaImage::from_raw(
        image.width as u32,
        image.height as u32,
        image.bytes.into_owned(),
    )
    .ok_or("剪贴板图片尺寸异常")?;
    buffer.save(path).map_err(|error| error.to_string())
}

#[cfg(windows)]
fn platform_capture() -> Result<PathBuf, String> {
    use std::process::Command;
    use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;

    // 用剪贴板序列号判断截图结果是否已经写入，避免误用截图前就存在的图片
    let before = unsafe { GetClipboardSequenceNumber() };
    Command::new("cmd")
        .args(["/C", "start", "", "ms-screenclip:"])
        .spawn()
        .map_err(|error| format!("无法打开系统截图工具：{error}"))?;

    let path = temp_path();
    let deadline = std::time::Instant::now() + Duration::from_secs(45);
    loop {
        std::thread::sleep(Duration::from_millis(250));
        if unsafe { GetClipboardSequenceNumber() } != before && save_clipboard_image(&path).is_ok() {
            return Ok(path);
        }
        if std::time::Instant::now() > deadline {
            return Err("已取消截图".into());
        }
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn platform_capture() -> Result<PathBuf, String> {
    Err("当前平台暂不支持截图".into())
}

#[tauri::command]
pub async fn capture_screenshot(
    app: tauri::AppHandle,
    default_name: String,
) -> Result<ScreenshotResult, String> {
    let window = app.get_webview_window("main");
    if let Some(window) = &window {
        let _ = window.hide();
    }
    // 等窗口真正隐藏，避免把自己拍进截图
    std::thread::sleep(Duration::from_millis(200));

    let capture = tauri::async_runtime::spawn_blocking(platform_capture)
        .await
        .map_err(|error| format!("截图线程异常：{error}"))?;

    // 无论成功与否都恢复主窗口
    if let Some(window) = &window {
        let _ = window.show();
        let _ = window.set_focus();
    }

    let temp = capture?;
    let copied = copy_image_to_clipboard(&temp).is_ok();

    let dialog_app = app.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_dialog::DialogExt;
        let directory = dialog_app
            .path()
            .picture_dir()
            .ok()
            .map(|dir| dir.join("fEditor 截图"));
        if let Some(directory) = &directory {
            let _ = std::fs::create_dir_all(directory);
        }
        let mut builder = dialog_app
            .dialog()
            .file()
            .set_file_name(&default_name)
            .add_filter("PNG 图片", &["png"]);
        if let Some(directory) = directory {
            builder = builder.set_directory(directory);
        }
        builder.blocking_save_file()
    })
    .await
    .map_err(|error| format!("对话框线程异常：{error}"))?;

    let path = saved.and_then(|file| file.into_path().ok());
    if let Some(target) = &path {
        std::fs::copy(&temp, target).map_err(|error| format!("保存截图失败：{error}"))?;
    }
    let _ = std::fs::remove_file(&temp);

    Ok(ScreenshotResult {
        path: path.map(|value| value.display().to_string()),
        copied,
    })
}
