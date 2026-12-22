// 自绘区域截图：触发后先抓一张整屏原图，再弹出全屏无边框窗口让用户直接
// 鼠标圈选（QQ/微信截图的交互方式），不走系统截图工具的模式浮条。
// 流程：隐藏主窗 → 抓整屏 → 临时 PNG → 打开 capture 窗口圈选 →
// 裁剪 → 复制到剪贴板 → 关闭 capture 窗口 → 恢复主窗。

use std::path::PathBuf;
use std::sync::Mutex;

use image::RgbaImage;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindowBuilder};

const LABEL: &str = "capture";

// 屏幕录制权限检查。macOS 上未授权时只让截图不可用，其他功能不受影响
#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
}

/// 临时整屏截图路径：圈选完成后按坐标从原图裁剪
static TEMP_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);

/// 截图期间主窗口的状态：恢复时决定要不要抢回焦点
#[derive(Default)]
pub struct CaptureState {
    pub main_was_focused: Mutex<bool>,
}

/// 旧截图模块的工具函数：剪贴板写图与临时文件命名
use crate::screenshot::{copy_image_to_clipboard, temp_path};

/// 抓取主显示器整屏，返回 RGBA 图像
#[cfg(windows)]
fn grab_screen() -> Result<RgbaImage, String> {
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        SRCCOPY,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

    unsafe {
        let width = GetSystemMetrics(SM_CXSCREEN);
        let height = GetSystemMetrics(SM_CYSCREEN);
        if width <= 0 || height <= 0 {
            return Err("无法获取屏幕尺寸".into());
        }

        let screen_dc = GetDC(None);
        if screen_dc.is_invalid() {
            return Err("无法获取屏幕设备上下文".into());
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        let bitmap = CreateCompatibleBitmap(screen_dc, width, height);
        if bitmap.is_invalid() {
            return Err("创建屏幕位图失败".into());
        }
        let old = SelectObject(mem_dc, bitmap.into());

        BitBlt(mem_dc, 0, 0, width, height, Some(screen_dc), 0, 0, SRCCOPY)
            .map_err(|error| format!("抓取屏幕失败：{error}"))?;
        let _ = SelectObject(mem_dc, old);

        let mut result: Result<RgbaImage, String> = Err("抓取屏幕失败".into());
        // 请求自顶向下的 32 位 BGRA 数据
        let mut bmi = BITMAPINFO::default();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = width;
        // 负高度表示按自顶向下行序输出
        bmi.bmiHeader.biHeight = -height;
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB.0;

        let mut buffer = vec![0u8; (width as usize) * (height as usize) * 4];
        let lines = GetDIBits(
            mem_dc,
            bitmap,
            0,
            height as u32,
            Some(buffer.as_mut_ptr() as *mut std::ffi::c_void),
            &mut bmi,
            DIB_RGB_COLORS,
        );
        if lines == height {
            // GDI 给的是 BGRA 序，转成图像库要的 RGBA
            for pixel in buffer.chunks_exact_mut(4) {
                pixel.swap(0, 2);
            }
            result = RgbaImage::from_raw(width as u32, height as u32, buffer)
                .ok_or_else(|| "屏幕位图尺寸异常".to_string());
        } else {
            result = Err("读取屏幕位图数据失败".into());
        }

        let _ = DeleteObject(bitmap.into());
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(None, screen_dc);
        result
    }
}

/// macOS：系统 screencapture 抓整屏（-x 静音，非交互，不弹任何界面）
#[cfg(target_os = "macos")]
fn grab_screen() -> Result<RgbaImage, String> {
    let path = temp_path();
    let status = std::process::Command::new("/usr/sbin/screencapture")
        .args(["-x", "-t", "png"])
        .arg(&path)
        .status()
        .map_err(|error| format!("无法启动系统截图工具：{error}"))?;
    if !status.success() || !path.exists() {
        return Err("抓取屏幕失败".into());
    }
    let image = image::open(&path)
        .map_err(|error| format!("读取屏幕截图失败：{error}"))?
        .into_rgba8();
    let _ = std::fs::remove_file(&path);
    Ok(image)
}

#[cfg(not(any(target_os = "macos", windows)))]
fn grab_screen() -> Result<RgbaImage, String> {
    Err("当前平台暂不支持截图".into())
}

/// 关闭 capture 窗口并恢复主窗口，清掉临时文件
fn close_and_restore(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.close();
    }
    let was_focused = if let Some(state) = app.try_state::<CaptureState>() {
        let entry = state
            .main_was_focused
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let value = *entry;
        drop(entry);
        value
    } else {
        false
    };
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        if was_focused {
            let _ = main.set_focus();
        }
    }
    if let Ok(mut slot) = TEMP_PATH.lock() {
        if let Some(path) = slot.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// 应用内菜单与全局快捷键的统一入口：抓屏并打开圈选窗口
pub async fn begin_capture(app: AppHandle) {
    match run_begin(&app).await {
        Ok(()) => {}
        // 全局快捷键路径没有弹窗，只在状态栏提示，其他功能照常使用
        Err(text) if text == "SCREEN_RECORDING_DENIED" => {
            close_and_restore(&app);
            let _ = app.emit("screenshot-result", "截图需要「屏幕录制」权限，其他功能不受影响");
        }
        Err(text) => {
            // 失败也要恢复主窗口，不能让应用凭空消失
            close_and_restore(&app);
            let _ = app.emit("screenshot-result", text);
        }
    }
}

async fn run_begin(app: &AppHandle) -> Result<(), String> {
    // 没有录屏权限时直接返回：不隐藏主窗口、不调用系统抓屏，避免触发系统弹窗
    #[cfg(target_os = "macos")]
    if !unsafe { CGPreflightScreenCaptureAccess() } {
        return Err("SCREEN_RECORDING_DENIED".into());
    }

    let window = app.get_webview_window("main");
    if let Some(state) = app.try_state::<CaptureState>() {
        if let Ok(mut entry) = state.main_was_focused.lock() {
            *entry = window
                .as_ref()
                .and_then(|window| window.is_focused().ok())
                .unwrap_or(false);
        }
    }

    // 可见窗口会进截屏画面，先隐藏；最小化的拍不到，不用动
    let minimized = window
        .as_ref()
        .and_then(|window| window.is_minimized().ok())
        .unwrap_or(false);
    if !minimized {
        if let Some(window) = &window {
            let _ = window.hide();
        }
        // 等窗口真正隐藏，避免把自己拍进原图
        std::thread::sleep(std::time::Duration::from_millis(200));
    }

    let grab = tauri::async_runtime::spawn_blocking(grab_screen)
        .await
        .map_err(|error| format!("截图线程异常：{error}"))??;

    // 原图先落一份临时 PNG，capture 页通过媒体协议加载
    let path = temp_path();
    grab.save(&path).map_err(|error| format!("保存截图失败：{error}"))?;
    if let Ok(mut slot) = TEMP_PATH.lock() {
        *slot = Some(path.clone());
    }

    open_capture_window(app, &path)
}

fn open_capture_window(app: &AppHandle, image_path: &PathBuf) -> Result<(), String> {
    // 已有旧窗口先关掉，避免叠层
    if let Some(old) = app.get_webview_window(LABEL) {
        let _ = old.close();
    }

    let monitor = app
        .primary_monitor()
        .ok()
        .flatten()
        .ok_or("无法获取显示器信息")?;
    let scale = monitor.scale_factor();
    let size = monitor.size();
    let window = WebviewWindowBuilder::new(
        app,
        LABEL,
        WebviewUrl::App("src/pages/capture.html".into()),
    )
    .title("截图")
    .position(0.0, 0.0)
    .inner_size(size.width as f64 / scale, size.height as f64 / scale)
    .decorations(false)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .focused(true)
    .shadow(false)
    .build()
    .map_err(|error| error.to_string())?;
    // builder.position 是逻辑像素，直接再设物理 (0,0) 保证精确盖住主屏
    let _ = window.set_position(PhysicalPosition::new(0, 0));

    // 图片路径发给 capture 页，由它用媒体协议构造 URL
    let _ = app.emit_to(LABEL, "capture-image", image_path.to_string_lossy().to_string());
    Ok(())
}

/// capture 页加载完成后主动取临时截图路径。
/// 不用 emit 推送：窗口 build 完成时 webview 脚本往往还没跑起来，
/// 事件会丢，表现为圈选窗口黑屏。
#[tauri::command]
pub fn capture_image_path() -> Option<String> {
    TEMP_PATH
        .lock()
        .ok()
        .and_then(|slot| slot.clone())
        .map(|path| path.to_string_lossy().to_string())
}

/// 圈选完成：按物理像素坐标从原图裁剪，复制到剪贴板
#[tauri::command]
pub async fn finish_capture(
    app: AppHandle,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<(), String> {
    // 先取原图再关窗：close_and_restore 会清掉临时文件
    let source = TEMP_PATH
        .lock()
        .ok()
        .and_then(|slot| slot.clone())
        .ok_or("截图数据已失效")?;

    let result = (|| -> Result<(), String> {
        let image = image::open(&source)
            .map_err(|error| format!("读取截图失败：{error}"))?
            .into_rgba8();
        // 坐标按物理像素；image 的 crop 会在越界时自动收敛
        let cropped = image::imageops::crop_imm(
            &image,
            x.max(0) as u32,
            y.max(0) as u32,
            width.max(1),
            height.max(1),
        )
        .to_image();
        let temp = temp_path();
        cropped.save(&temp).map_err(|error| format!("写入临时文件失败：{error}"))?;
        let copied = copy_image_to_clipboard(&temp).is_ok();
        let _ = std::fs::remove_file(&temp);
        if copied {
            Ok(())
        } else {
            Err("写入剪贴板失败".into())
        }
    })();

    close_and_restore(&app);
    match result {
        Ok(()) => {
            let _ = app.emit("screenshot-result", "截图已复制到剪贴板");
            Ok(())
        }
        Err(text) => Err(text),
    }
}

/// Esc 取消圈选：关窗恢复，不打扰
#[tauri::command]
pub async fn cancel_capture(app: AppHandle) -> Result<(), String> {
    close_and_restore(&app);
    let _ = app.emit("screenshot-result", "已取消截图");
    Ok(())
}

/// 应用内菜单触发的入口（与全局快捷键走同一条链路）
#[tauri::command]
pub async fn start_capture(app: AppHandle) -> Result<(), String> {
    match run_begin(&app).await {
        Ok(()) => Ok(()),
        // 菜单入口把权限缺失返回给前端，由前端弹「去授权」提示
        Err(text) if text == "SCREEN_RECORDING_DENIED" => {
            close_and_restore(&app);
            Err(text)
        }
        Err(text) => {
            close_and_restore(&app);
            let _ = app.emit("screenshot-result", text);
            Ok(())
        }
    }
}

/// 触发一次屏幕录制授权请求并打开系统设置（仅 macOS 需要）
#[tauri::command]
pub fn open_screen_recording_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        // 先请求一次，让系统把 fEditor 登记到录屏权限列表
        let _ = unsafe { CGRequestScreenCaptureAccess() };
        std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
            .status()
            .map_err(|error| format!("无法打开系统设置：{error}"))?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("当前平台不需要屏幕录制权限".into())
    }
}
