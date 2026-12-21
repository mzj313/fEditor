// 截图公共工具：剪贴板写图与临时文件命名。
// 圈选流程在 screen_capture.rs（自绘窗口选区），这里只保留跨模块复用的部分。

use std::path::{Path, PathBuf};

/// 截图完成后把 PNG 放进系统剪贴板，方便直接粘贴
pub fn copy_image_to_clipboard(path: &Path) -> Result<(), String> {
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
pub fn temp_path() -> PathBuf {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    std::env::temp_dir().join(format!("feditor-shot-{stamp}.png"))
}
