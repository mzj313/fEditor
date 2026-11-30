use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    // 只有 Windows 目标才需要图标与内嵌的主程序
    let target = std::env::var("TARGET").unwrap_or_default();
    if !target.contains("windows") {
        return;
    }

    embed_icon();
    embed_payloads();
}

fn embed_icon() {
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("缺少 OUT_DIR"));
    let icon = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("src-tauri")
        .join("icons")
        .join("icon.ico");

    if !icon.exists() {
        println!("cargo:warning=未找到图标文件，跳过图标嵌入");
        return;
    }

    // windres 用正斜杠路径更稳，避免反斜杠被当成转义字符
    let icon_path = icon.to_string_lossy().replace('\\', "/");
    let rc_path = out_dir.join("launcher.rc");
    let res_path = out_dir.join("launcher_res.o");
    let rc_content = format!("1 ICON \"{}\"\n", icon_path);
    std::fs::write(&rc_path, rc_content).expect("写入 rc 文件失败");

    let windres = locate_windres().expect("未找到 windres，无法嵌入图标");
    let status = Command::new(windres)
        .args([
            rc_path.to_string_lossy().as_ref(),
            "-O",
            "coff",
            "-o",
            res_path.to_string_lossy().as_ref(),
        ])
        .status()
        .expect("执行 windres 失败");

    if !status.success() {
        panic!("windres 编译资源失败");
    }

    // 把资源对象文件作为链接参数交给 rustc，图标才会进入最终的 exe
    println!("cargo:rustc-link-arg={}", res_path.display());
    println!("cargo:rerun-if-changed={}", icon.display());
}

/// 主程序和 WebView2 加载器在构建期压缩后嵌入：直接内嵌未压缩字节
/// 会让启动器体积多出 4 MB 左右，运行时解压到缓存目录即可。
fn embed_payloads() {
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("缺少 OUT_DIR"));
    let release = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("src-tauri")
        .join("target")
        .join("release");

    for (name, output) in [
        ("file-editor.exe", "file-editor.exe.deflate"),
        ("WebView2Loader.dll", "WebView2Loader.dll.deflate"),
    ] {
        let source = release.join(name);
        if !source.exists() {
            panic!(
                "未找到 {}，请先构建主程序（scripts\\build-single.bat）",
                source.display()
            );
        }
        compress_if_changed(&source, &out_dir.join(output));
        println!("cargo:rerun-if-changed={}", source.display());
    }
}

/// 内容没变就不重写，避免多余地触发启动器重编
fn compress_if_changed(source: &Path, dest: &Path) {
    let mut input = std::fs::File::open(source).expect("读取待内嵌文件失败");
    let mut encoder = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::best());
    std::io::copy(&mut input, &mut encoder).expect("压缩待内嵌文件失败");
    let compressed = encoder.finish().expect("压缩待内嵌文件失败");

    if std::fs::read(dest).map(|old| old == compressed).unwrap_or(false) {
        return;
    }
    let mut file = std::fs::File::create(dest).expect("写入压缩数据失败");
    file.write_all(&compressed).expect("写入压缩数据失败");
}

/// 依次尝试 PATH 上的 windres 与常见 MSYS2 安装位置
fn locate_windres() -> Option<String> {
    let candidates = [
        "windres.exe",
        "C:/msys64/mingw64/bin/windres.exe",
        "C:/msys64/mingw64/x86_64-w64-mingw32/bin/windres.exe",
    ];
    candidates
        .iter()
        .find(|c| Command::new(*c).arg("--version").output().is_ok())
        .map(|c| c.to_string())
}
