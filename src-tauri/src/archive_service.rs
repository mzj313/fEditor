use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use encoding_rs::GB18030;
use flate2::read::GzDecoder;
use serde::Serialize;
use tar::Archive as TarArchive;
use zip::ZipArchive;

/// 单个条目解压上限，防止压缩炸弹把临时目录撑爆
const MAX_ENTRY_SIZE: u64 = 100 * 1024 * 1024;
/// 解压目录超过这个时间，会在下次列目录时被顺手清掉
const TEMP_TTL: Duration = Duration::from_secs(3 * 24 * 60 * 60);

#[derive(Serialize)]
pub struct ArchiveEntry {
    pub index: usize,
    /// 统一用 / 分隔的相对路径；显式目录条目不带末尾斜杠
    pub name: String,
    pub dir: bool,
    pub size: u64,
    pub compressed: u64,
    /// Unix 秒；条目没带时间时为 null
    pub mtime: Option<i64>,
}

#[derive(Serialize)]
pub struct ArchiveListing {
    pub format: String,
    pub entries: Vec<ArchiveEntry>,
}

#[derive(Clone, Copy, PartialEq)]
enum Format {
    Zip,
    Tar,
    TarGz,
}

fn format_of(path: &Path) -> Result<Format, String> {
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .ok_or_else(|| "无法识别压缩包类型".to_string())?;
    if name.ends_with(".tar.gz") || name.ends_with(".tgz") {
        return Ok(Format::TarGz);
    }
    if name.ends_with(".tar") {
        return Ok(Format::Tar);
    }
    if [".zip", ".jar", ".war", ".apk", ".xpi", ".aar"]
        .iter()
        .any(|ext| name.ends_with(ext))
    {
        return Ok(Format::Zip);
    }
    if name.ends_with(".gz") {
        return Err("单个 .gz 流不支持预览，仅支持 .tar.gz / .tgz".to_string());
    }
    if [".7z", ".rar", ".bz2", ".xz", ".zst", ".zipx", ".cab"]
        .iter()
        .any(|ext| name.ends_with(ext))
    {
        return Err("暂不支持该压缩包格式，目前仅支持 zip 家族与 .tar / .tar.gz / .tgz".to_string());
    }
    Err("不支持的压缩包格式".to_string())
}

/// ZIP 通用标志位为 UTF-8 时直接按 UTF-8 解，否则国内老工具多写 GBK；
/// 先试 UTF-8、失败退 GB18030，与主流解压工具行为一致。
fn decode_name(raw: &[u8]) -> String {
    match std::str::from_utf8(raw) {
        Ok(text) => text.to_string(),
        Err(_) => {
            let (text, _, _) = GB18030.decode(raw);
            text.into_owned()
        }
    }
}

fn normalize_entry_name(name: &str) -> String {
    name.replace('\\', "/").trim_end_matches('/').to_string()
}

/// 解压目标路径只保留相对文件名：拒绝 `..` 与盘符，防止 zip-slip 逃出临时目录
fn safe_relative(name: &str) -> Result<PathBuf, String> {
    let mut path = PathBuf::new();
    for part in name.split(['/', '\\']) {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." || part.contains(':') {
            return Err("条目路径包含非法字符，已拒绝解压".to_string());
        }
        path.push(part);
    }
    if path.as_os_str().is_empty() {
        return Err("条目没有有效的文件名".to_string());
    }
    Ok(path)
}

/// 按压缩包路径固定出一个临时目录，重复打开同一压缩包不会解出多份
fn temp_root(archive: &Path) -> PathBuf {
    let mut hash: u32 = 0x811c_9dc5;
    for byte in archive.to_string_lossy().as_bytes() {
        hash ^= u32::from(*byte);
        hash = hash.wrapping_mul(0x0100_0193);
    }
    let stem: String = archive
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "archive".to_string())
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '-' || *c == '_')
        .take(40)
        .collect();
    let stem = if stem.is_empty() {
        "archive".to_string()
    } else {
        stem
    };
    std::env::temp_dir()
        .join("feditor-archives")
        .join(format!("{stem}-{hash:08x}"))
}

/// 清理过期解压目录；失败无妨（可能正被预览标签占用）
fn sweep_temp_dirs() {
    let root = std::env::temp_dir().join("feditor-archives");
    let Ok(items) = fs::read_dir(&root) else {
        return;
    };
    let now = SystemTime::now();
    for item in items.flatten() {
        let Ok(modified) = item.metadata().and_then(|meta| meta.modified()) else {
            continue;
        };
        if now
            .duration_since(modified)
            .map(|age| age > TEMP_TTL)
            .unwrap_or(false)
        {
            let _ = fs::remove_dir_all(item.path());
        }
    }
}

fn open_stream(path: &Path, format: Format) -> Result<Box<dyn Read>, String> {
    let file = fs::File::open(path).map_err(|e| format!("无法打开压缩包：{e}"))?;
    match format {
        Format::Tar => Ok(Box::new(file)),
        Format::TarGz => Ok(Box::new(GzDecoder::new(file))),
        Format::Zip => Err("内部错误：ZIP 不走流式读取".to_string()),
    }
}

/// ZIP 的 DOS 时间没有时区，这里按墙上时间直接换算成秒。
/// 不用 zip 自带的 to_time（已废弃，且要额外启用 time 特性）。
fn dos_seconds(time: &zip::DateTime) -> Option<i64> {
    let year = i64::from(time.year());
    let month = i64::from(time.month());
    let day = i64::from(time.day());
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // 公历日期 → 1970-01-01 起的天数（Howard Hinnant 的 days_from_civil）
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(
        days * 86_400
            + i64::from(time.hour()) * 3600
            + i64::from(time.minute()) * 60
            + i64::from(time.second()),
    )
}

fn list_zip(path: &Path) -> Result<Vec<ArchiveEntry>, String> {
    let file = fs::File::open(path).map_err(|e| format!("无法打开压缩包：{e}"))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("压缩包已损坏或格式不符：{e}"))?;
    let mut entries = Vec::with_capacity(archive.len());
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|e| format!("读取条目失败：{e}"))?;
        entries.push(ArchiveEntry {
            index,
            dir: entry.is_dir(),
            name: normalize_entry_name(&decode_name(entry.name_raw())),
            size: entry.size(),
            compressed: entry.compressed_size(),
            mtime: entry.last_modified().and_then(|time| dos_seconds(&time)),
        });
    }
    Ok(entries)
}

fn list_tar(path: &Path, format: Format) -> Result<Vec<ArchiveEntry>, String> {
    let mut archive = TarArchive::new(open_stream(path, format)?);
    let items = archive
        .entries()
        .map_err(|e| format!("压缩包已损坏：{e}"))?;
    let mut entries = Vec::new();
    for (index, item) in items.enumerate() {
        let item = item.map_err(|e| format!("读取条目失败：{e}"))?;
        let size = item.header().size().unwrap_or(0);
        entries.push(ArchiveEntry {
            index,
            dir: item.header().entry_type().is_dir(),
            name: normalize_entry_name(&decode_name(item.path_bytes().as_ref())),
            size,
            // tar 本身不压缩，压缩后大小与原始一致
            compressed: size,
            mtime: item.header().mtime().ok().map(|time| time as i64),
        });
    }
    Ok(entries)
}

#[tauri::command]
pub fn archive_list(path: String) -> Result<ArchiveListing, String> {
    let path = PathBuf::from(path);
    let format = format_of(&path)?;
    sweep_temp_dirs();
    let entries = match format {
        Format::Zip => list_zip(&path)?,
        Format::Tar | Format::TarGz => list_tar(&path, format)?,
    };
    Ok(ArchiveListing {
        format: match format {
            Format::Zip => "zip",
            Format::Tar => "tar",
            Format::TarGz => "tar.gz",
        }
        .to_string(),
        entries,
    })
}

fn extract_zip(path: &Path, index: usize, dest_root: &Path) -> Result<PathBuf, String> {
    let file = fs::File::open(path).map_err(|e| format!("无法打开压缩包：{e}"))?;
    let mut archive =
        ZipArchive::new(file).map_err(|e| format!("压缩包已损坏或格式不符：{e}"))?;
    let mut entry = archive
        .by_index(index)
        .map_err(|e| format!("读取条目失败：{e}"))?;
    if entry.is_dir() {
        return Err("该条目是目录，无法直接打开".to_string());
    }
    if entry.size() > MAX_ENTRY_SIZE {
        return Err(format!(
            "条目超过 {} MB，已拒绝解压",
            MAX_ENTRY_SIZE / (1024 * 1024)
        ));
    }
    let name = normalize_entry_name(&decode_name(entry.name_raw()));
    let dest = dest_root.join(safe_relative(&name)?);
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建临时目录失败：{e}"))?;
    }
    let mut out = fs::File::create(&dest).map_err(|e| format!("创建临时文件失败：{e}"))?;
    // take 多给一个字节：写出超限时能察觉并删除半成品，防止压缩炸弹
    let written = io::copy(&mut (&mut entry).take(MAX_ENTRY_SIZE + 1), &mut out)
        .map_err(|e| format!("解压失败：{e}"))?;
    drop(out);
    if written > MAX_ENTRY_SIZE {
        let _ = fs::remove_file(&dest);
        return Err(format!(
            "条目解压后超过 {} MB，已拒绝",
            MAX_ENTRY_SIZE / (1024 * 1024)
        ));
    }
    Ok(dest)
}

fn extract_tar(
    path: &Path,
    format: Format,
    index: usize,
    dest_root: &Path,
) -> Result<PathBuf, String> {
    let mut archive = TarArchive::new(open_stream(path, format)?);
    let items = archive
        .entries()
        .map_err(|e| format!("压缩包已损坏：{e}"))?;
    for (current, item) in items.enumerate() {
        if current != index {
            continue;
        }
        let mut item = item.map_err(|e| format!("读取条目失败：{e}"))?;
        if item.header().entry_type().is_dir() {
            return Err("该条目是目录，无法直接打开".to_string());
        }
        let size = item.header().size().unwrap_or(0);
        if size > MAX_ENTRY_SIZE {
            return Err(format!(
                "条目超过 {} MB，已拒绝解压",
                MAX_ENTRY_SIZE / (1024 * 1024)
            ));
        }
        let name = normalize_entry_name(&decode_name(item.path_bytes().as_ref()));
        let dest = dest_root.join(safe_relative(&name)?);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建临时目录失败：{e}"))?;
        }
        let mut out = fs::File::create(&dest).map_err(|e| format!("创建临时文件失败：{e}"))?;
        let written = io::copy(&mut (&mut item).take(MAX_ENTRY_SIZE + 1), &mut out)
            .map_err(|e| format!("解压失败：{e}"))?;
        drop(out);
        if written > MAX_ENTRY_SIZE {
            let _ = fs::remove_file(&dest);
            return Err(format!(
                "条目解压后超过 {} MB，已拒绝",
                MAX_ENTRY_SIZE / (1024 * 1024)
            ));
        }
        return Ok(dest);
    }
    Err("条目序号超出范围".to_string())
}

#[tauri::command]
pub fn archive_extract(path: String, index: usize) -> Result<String, String> {
    let path = PathBuf::from(path);
    let format = format_of(&path)?;
    let dest_root = temp_root(&path);
    let dest = match format {
        Format::Zip => extract_zip(&path, index, &dest_root)?,
        Format::Tar | Format::TarGz => extract_tar(&path, format, index, &dest_root)?,
    };
    Ok(dest.to_string_lossy().into_owned())
}
