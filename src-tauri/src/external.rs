//! 用系统默认程序打开外部链接，以及在系统文件管理器中定位文件。
//! WebView 里的 window.open 不会交给系统浏览器，Tauri 也没有默认处理，
//! 所以预览里的 http/https/mailto 链接统一走这个命令。

/// 允许的协议白名单：限制在这里，避免该命令被用来启动任意本地程序
fn allowed(url: &str) -> bool {
    let lower = url.trim().to_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("mailto:")
}

#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    if !allowed(&url) {
        return Err("只支持打开网页链接".to_string());
    }
    open_url(url.trim())
}

/// 用系统默认程序打开本地文件（HTML 交给浏览器、图片交给看图工具等）
#[tauri::command]
pub fn open_path_external(path: String) -> Result<(), String> {
    if !std::path::Path::new(&path).exists() {
        return Err("路径不存在".to_string());
    }
    open_url(&path)
}

/// 在系统文件管理器中定位路径：文件选中显示，目录直接打开。
#[tauri::command]
pub fn reveal_in_file_manager(path: String) -> Result<(), String> {
    let target = std::path::Path::new(&path);
    if !target.exists() {
        return Err("路径不存在".to_string());
    }
    reveal(target, target.is_dir())
}

#[cfg(target_os = "windows")]
fn reveal(target: &std::path::Path, is_dir: bool) -> Result<(), String> {
    // 前端传来的路径是正斜杠，explorer 的 /select 只认反斜杠，且必须和路径连成同一个参数，
    // 拆成两个参数时会被忽略、只打开默认目录
    let text = target.to_string_lossy().replace('/', "\\");
    let mut command = std::process::Command::new("explorer");
    if is_dir {
        command.arg(&text);
    } else {
        // explorer 成功也会返回非 0，只 spawn 不等退出码
        command.arg(format!("/select,{text}"));
    }
    command
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法打开文件资源管理器：{e}"))
}

#[cfg(target_os = "macos")]
fn reveal(target: &std::path::Path, is_dir: bool) -> Result<(), String> {
    let mut command = std::process::Command::new("open");
    // -R 让 Finder 打开父目录并选中目标；目录本身则直接打开
    if !is_dir {
        command.arg("-R");
    }
    command
        .arg(target)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法打开 Finder：{e}"))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn reveal(target: &std::path::Path, is_dir: bool) -> Result<(), String> {
    let directory = if is_dir {
        target.to_path_buf()
    } else {
        target
            .parent()
            .map(std::path::Path::to_path_buf)
            .unwrap_or_else(|| target.to_path_buf())
    };
    std::process::Command::new("xdg-open")
        .arg(directory)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法打开文件管理器：{e}"))
}

#[cfg(target_os = "windows")]
fn open_url(url: &str) -> Result<(), String> {
    use std::ffi::c_void;

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn ShellExecuteW(
            hwnd: *mut c_void,
            operation: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show: i32,
        ) -> *mut c_void;
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    let operation = wide("open");
    let target = wide(url);
    // SW_SHOWNORMAL = 1：交给系统默认浏览器
    let result = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            target.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    // ShellExecuteW 返回值 <= 32 表示失败
    if result as isize <= 32 {
        return Err("系统没有可打开该链接的程序".to_string());
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn open_url(url: &str) -> Result<(), String> {
    std::process::Command::new("open")
        .arg(url)
        .status()
        .map_err(|e| format!("无法打开链接：{e}"))?;
    Ok(())
}

#[cfg(all(unix, not(target_os = "macos")))]
fn open_url(url: &str) -> Result<(), String> {
    std::process::Command::new("xdg-open")
        .arg(url)
        .status()
        .map_err(|e| format!("无法打开链接：{e}"))?;
    Ok(())
}
