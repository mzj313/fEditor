use std::fs;
use std::io::{BufRead, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use chardetng::EncodingDetector;
use encoding_rs::{GB18030, GBK, UTF_8};
use serde::Serialize;
use tauri::State;

/// 文本文件读取上限；再大一次性读进内存并做字符串解码会明显卡顿
const MAX_SIZE: u64 = 100 * 1024 * 1024;
/// 超限错误的固定前缀，后面直接拼字节数；前端据此弹窗询问是否强制打开
const TOO_LARGE_PREFIX: &str = "FILE_TOO_LARGE:";
// Markdown 内嵌图片只走内存传输，单独放宽上限，但仍设阈值避免超大文件卡死渲染
const MAX_BINARY_SIZE: u64 = 50 * 1024 * 1024;
const EXTERNAL_MODIFIED: &str = "EXTERNAL_MODIFIED";

/// 打开对话框的扩展名白名单：文本 + 所有只读预览格式。
/// macOS 的原生对话框会按过滤器把不在列表里的文件置灰，漏掉 pdf / mp4 就选不了。
const OPEN_EXTENSIONS: &[&str] = &[
    "md", "markdown", "txt", "text", "log", "sql", "json", "yaml", "yml", "csv", "ini", "xml",
    "toml", "rs", "ts", "js", "py", "java", "go", "c", "cpp", "h", "css", "html", "sh", "bat",
    // 脚本类：.command 是 macOS 双击运行的 shell 脚本，漏掉会在原生对话框里置灰
    "cmd", "command", "ps1", "psm1", "bash", "zsh",
    // 前端与工程文件，file-langs 已支持高亮，白名单同步避免选不中
    "jsx", "tsx", "vue", "mjs", "cjs", "mts", "cts", "scss", "less", "sass",
    "properties", "env", "editorconfig", "xsd", "xsl", "xslt", "plist", "xaml",
    "csproj", "props", "targets", "resx", "config", "wsdl", "dockerfile",
    "pdf", "docx", "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "mp3", "m4a", "wav",
    "aac", "flac", "mp4", "webm",
    // 压缩包：结构预览用，.gz 单独列出以便对裸 gz 流给出明确提示；
    // 7z / rar 等暂不解析的格式也放进来，打开后由预览面板提示不支持
    "zip", "jar", "war", "apk", "xpi", "aar", "tar", "tgz", "gz",
    "7z", "rar", "bz2", "xz", "zst", "zipx", "cab",
];

/// 保存对话框只允许文本格式，二进制预览标签本来就不能保存
const TEXT_EXTENSIONS: &[&str] = &[
    "md", "markdown", "txt", "text", "log", "sql", "json", "yaml", "yml", "csv", "ini", "xml",
    "toml", "rs", "ts", "js", "py", "java", "go", "c", "cpp", "h", "css", "html", "sh", "bat",
    "cmd", "command", "ps1", "psm1", "bash", "zsh",
    "jsx", "tsx", "vue", "mjs", "cjs", "mts", "cts", "scss", "less", "sass",
    "properties", "env", "editorconfig", "xsd", "xsl", "xslt", "plist", "xaml",
    "csproj", "props", "targets", "resx", "config", "wsdl", "dockerfile",
];

/// 目录树里忽略的目录名，避免把构建产物和缓存也展示出来
const IGNORED_DIRS: &[&str] = &[
    ".git",
    ".svn",
    ".hg",
    "node_modules",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".venv",
    "venv",
    "dist",
    "build",
    "target",
    ".idea",
    ".next",
    ".nuxt",
    "coverage",
];

/// 应用级状态：记录当前浏览的根目录，文件树命令只允许访问它内部
#[derive(Default)]
pub struct AppState {
    pub root: Mutex<Option<PathBuf>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootInfo {
    pub path: String,
    pub name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathInfo {
    pub path: String,
    pub is_dir: bool,
    pub parent: Option<String>,
}

#[derive(Serialize)]
pub struct FilePayload {
    pub path: String,
    pub content: String,
    pub encoding: String,
    pub eol: String,
    pub has_bom: bool,
    pub mtime: u64,
    pub size: u64,
}

#[derive(Serialize)]
pub struct SaveResult {
    pub mtime: u64,
    pub size: u64,
}

/// 文本读取前的体积检查。用户在前端确认「仍要打开」后才会传 allow_large=true，
/// 此时不再拦截，由前端承担大文件卡顿的后果。
fn guard_text_size(len: u64, allow_large: bool) -> Result<(), String> {
    if len > MAX_SIZE && !allow_large {
        return Err(format!("{TOO_LARGE_PREFIX}{len}"));
    }
    Ok(())
}

fn mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    // Windows 的 canonicalize 会给路径加上 \\?\ 前缀，展示与回传时去掉更符合直觉
    text.strip_prefix("//?/")
        .map(|s| s.to_string())
        .unwrap_or(text)
}

fn lock_root(state: &AppState) -> Result<PathBuf, String> {
    state
        .root
        .lock()
        .map_err(|_| "读取根目录状态失败".to_string())?
        .clone()
        .ok_or_else(|| "还没有打开文件夹".to_string())
}

/// 把树操作限定在当前根目录内，防止 ../ 或符号链接逃逸
fn resolve_inside_root(state: &AppState, path: &str) -> Result<PathBuf, String> {
    let root = lock_root(state)?;
    let raw = PathBuf::from(path);
    let absolute = if raw.is_absolute() { raw } else { root.join(raw) };
    let canonical = fs::canonicalize(&absolute)
        .map_err(|_| format!("路径不存在或无法访问：{}", absolute.display()))?;
    if !canonical.starts_with(&root) {
        return Err("禁止访问根目录之外的路径".to_string());
    }
    Ok(canonical)
}

/// 取出开头的连续数字，供自然排序做数值比较
fn take_digits(chars: &mut std::iter::Peekable<std::str::Chars<'_>>) -> String {
    let mut digits = String::new();
    while let Some(next) = chars.peek() {
        if next.is_ascii_digit() {
            digits.push(*next);
            chars.next();
        } else {
            break;
        }
    }
    digits
}

/// 自然排序：数字段按数值比较，避免 "10." 排在 "2." 前面
fn natural_cmp(left: &str, right: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;

    let left_lower = left.to_lowercase();
    let right_lower = right.to_lowercase();
    let mut left_chars = left_lower.chars().peekable();
    let mut right_chars = right_lower.chars().peekable();

    loop {
        match (left_chars.peek().copied(), right_chars.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(left_char), Some(right_char)) => {
                if left_char.is_ascii_digit() && right_char.is_ascii_digit() {
                    let left_number = take_digits(&mut left_chars);
                    let right_number = take_digits(&mut right_chars);
                    // 去掉前导零后先比位数再比字面值，等价于比数值且不会溢出
                    let left_value = left_number.trim_start_matches('0');
                    let right_value = right_number.trim_start_matches('0');
                    let order = left_value
                        .len()
                        .cmp(&right_value.len())
                        .then_with(|| left_value.cmp(right_value));
                    if order != Ordering::Equal {
                        return order;
                    }
                } else {
                    if left_char != right_char {
                        return left_char.cmp(&right_char);
                    }
                    left_chars.next();
                    right_chars.next();
                }
            }
        }
    }
}

#[tauri::command]
pub fn set_root(state: State<'_, AppState>, path: String) -> Result<RootInfo, String> {
    let canonical = fs::canonicalize(&path).map_err(|_| "文件夹不存在或无法访问".to_string())?;
    if !canonical.is_dir() {
        return Err("请选择一个文件夹".to_string());
    }

    let name = canonical
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("未命名")
        .to_string();
    let display = display_path(&canonical);

    *state
        .root
        .lock()
        .map_err(|_| "保存根目录状态失败".to_string())? = Some(canonical);

    Ok(RootInfo {
        path: display,
        name,
    })
}

/// 拖拽进入时先判断是文件还是文件夹，再决定切换工作区还是打开文件
#[tauri::command]
pub fn inspect_path(path: String) -> Result<PathInfo, String> {
    let canonical = fs::canonicalize(&path).map_err(|_| "路径不存在或无法访问".to_string())?;
    let metadata = fs::metadata(&canonical).map_err(|e| format!("读取路径信息失败：{e}"))?;

    if !metadata.is_dir() && !metadata.is_file() {
        return Err("只支持文件和文件夹".to_string());
    }

    Ok(PathInfo {
        path: display_path(&canonical),
        is_dir: metadata.is_dir(),
        parent: canonical.parent().map(display_path),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathDetails {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub modified: u64,
    pub created: u64,
    pub readonly: bool,
}

/// 右键「属性」的详细信息；与 inspect_path 一样接受任意路径（可能被删除，失败时由前端提示）
#[tauri::command]
pub fn path_details(path: String) -> Result<PathDetails, String> {
    let target = fs::canonicalize(&path).map_err(|_| "路径不存在或无法访问".to_string())?;
    let metadata = fs::metadata(&target).map_err(|e| format!("读取文件信息失败：{e}"))?;
    // 部分文件系统没有创建时间，取不到时返回 0，前端隐藏该行
    let created = metadata
        .created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);

    Ok(PathDetails {
        name: target
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| display_path(&target)),
        path: display_path(&target),
        is_dir: metadata.is_dir(),
        size: metadata.len(),
        modified: mtime_ms(&metadata),
        created,
        readonly: metadata.permissions().readonly(),
    })
}

#[tauri::command]
pub fn read_tree(state: State<'_, AppState>, path: Option<String>) -> Result<Vec<Entry>, String> {
    let directory = match path {
        Some(value) => resolve_inside_root(&state, &value)?,
        None => lock_root(&state)?,
    };
    list_entries(&directory)
}

/// read_tree 的公共主体：读一个目录并按名称自然排序
fn list_entries(directory: &std::path::Path) -> Result<Vec<Entry>, String> {
    if !directory.is_dir() {
        return Err("目标不是文件夹".to_string());
    }

    let reader = fs::read_dir(&directory).map_err(|e| format!("读取目录失败：{e}"))?;
    let mut entries = Vec::new();

    for item in reader.flatten() {
        let file_type = match item.file_type() {
            Ok(value) => value,
            Err(_) => continue,
        };
        // 跳过符号链接，避免通过链接访问根目录之外的内容
        if file_type.is_symlink() {
            continue;
        }

        let name = item.file_name().to_string_lossy().to_string();
        if file_type.is_dir() && IGNORED_DIRS.contains(&name.as_str()) {
            continue;
        }

        let metadata = match item.metadata() {
            Ok(value) => value,
            Err(_) => continue,
        };

        entries.push(Entry {
            path: display_path(&item.path()),
            name,
            is_dir: file_type.is_dir(),
            size: metadata.len(),
            modified: mtime_ms(&metadata),
        });
    }

    entries.sort_by(|left, right| match (left.is_dir, right.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => natural_cmp(&left.name, &right.name).then_with(|| left.name.cmp(&right.name)),
    });

    Ok(entries)
}

/// 「此电脑」虚拟根的盘符条目
#[derive(serde::Serialize)]
pub struct DriveInfo {
    /// 盘符根路径，如 `C:\`
    path: String,
    /// 显示名，目前直接用盘符路径
    name: String,
}

/// 枚举可用的顶层位置：此电脑视图使用，不受工作区根限制。
/// Windows 列盘符（A-Z 存在性探测）；macOS 列文件系统根与挂载卷（访达的「位置」）；
/// Linux 退化为根目录。只返回顶层路径本身，不含任何目录内容
#[tauri::command]
pub fn list_drives() -> Vec<DriveInfo> {
    let mut drives = Vec::new();
    if cfg!(target_os = "macos") {
        // 内置磁盘对应文件系统根；/Volumes 下是包括 U 盘、网络卷在内的全部挂载点
        drives.push(DriveInfo {
            path: "/".to_string(),
            name: "Macintosh HD".to_string(),
        });
        if let Ok(entries) = fs::read_dir("/Volumes") {
            for item in entries.flatten() {
                let path = item.path().to_string_lossy().to_string();
                if item.path().is_dir() {
                    drives.push(DriveInfo { name: path.clone(), path });
                }
            }
        }
    } else if cfg!(target_os = "windows") {
        for letter in b'A'..=b'Z' {
            let path = format!("{}:\\", letter as char);
            let exists = fs::metadata(&path).map(|meta| meta.is_dir()).unwrap_or(false);
            if exists {
                drives.push(DriveInfo { name: path.clone(), path });
            }
        }
    } else {
        drives.push(DriveInfo {
            path: "/".to_string(),
            name: "/".to_string(),
        });
    }
    drives
}

/// 工作区根之外的目录浏览：此电脑视图展开盘符后用。
/// 条目规则与 read_tree 完全一致；这是本地磁盘浏览器的预期行为
#[tauri::command]
pub fn read_dir_global(path: String) -> Result<Vec<Entry>, String> {
    list_entries(&std::path::PathBuf::from(&path))
}

/// 搜索命中的文件；depth 是相对搜索起点的子目录层数，0 表示起点自身这一层
#[derive(serde::Serialize)]
pub struct SearchHit {
    path: String,
    name: String,
    depth: u32,
}

/// 资源管理器文件名搜索：从起点目录逐层下探，关键字按忽略大小写的包含匹配。
/// max_depth 是额外下探的子目录层数，0 表示只看当前层，u32::MAX 表示不限。
#[tauri::command]
pub fn search_files(
    state: State<'_, AppState>,
    root: Option<String>,
    keyword: String,
    max_depth: u32,
) -> Result<Vec<SearchHit>, String> {
    let start = match root {
        Some(value) => resolve_inside_root(&state, &value)?,
        None => lock_root(&state)?,
    };
    if !start.is_dir() {
        return Err("目标不是文件夹".to_string());
    }

    let needle = keyword.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }

    // 结果与访问量双上限：不限深度时避免超大工作区把界面拖死
    const MAX_HITS: usize = 500;
    const MAX_VISITED: usize = 200_000;

    let mut hits = Vec::new();
    let mut queue = std::collections::VecDeque::from([(start, 0u32)]);
    let mut visited = 0usize;

    while let Some((dir, depth)) = queue.pop_front() {
        let Ok(reader) = fs::read_dir(&dir) else {
            continue;
        };
        for item in reader.flatten() {
            visited += 1;
            if visited > MAX_VISITED || hits.len() >= MAX_HITS {
                break;
            }
            let Ok(file_type) = item.file_type() else {
                continue;
            };
            // 与 read_tree 保持一致：符号链接一律跳过，忽略目录不下探也不显示
            if file_type.is_symlink() {
                continue;
            }
            let name = item.file_name().to_string_lossy().to_string();
            if file_type.is_dir() {
                if IGNORED_DIRS.contains(&name.as_str()) {
                    continue;
                }
                if depth < max_depth {
                    queue.push_back((item.path(), depth + 1));
                }
                continue;
            }
            if name.to_lowercase().contains(&needle) {
                hits.push(SearchHit {
                    path: display_path(&item.path()),
                    name,
                    depth,
                });
            }
        }
        if hits.len() >= MAX_HITS || visited > MAX_VISITED {
            break;
        }
    }

    hits.sort_by(|a, b| natural_cmp(&a.name, &b.name).then_with(|| a.path.cmp(&b.path)));
    Ok(hits)
}

/// 全文搜索的单条命中；line 从 1 开始，text 是去除首尾空白后的行内容
#[derive(serde::Serialize)]
pub struct ContentHit {
    pub path: String,
    pub name: String,
    pub line: u32,
    pub text: String,
}

/// 目录内全文搜索：逐行匹配，支持大小写敏感与正则两种模式。
/// 只读文本文件并跳过二进制，避免把图片、压缩包当成文本扫一遍。
#[tauri::command]
pub fn search_content(
    state: State<'_, AppState>,
    root: Option<String>,
    query: String,
    case_sensitive: bool,
    use_regex: bool,
) -> Result<Vec<ContentHit>, String> {
    let start = match root {
        Some(value) => resolve_inside_root(&state, &value)?,
        None => lock_root(&state)?,
    };
    if !start.is_dir() {
        return Err("目标不是文件夹".to_string());
    }

    let keyword = query.trim();
    if keyword.is_empty() {
        return Ok(Vec::new());
    }

    // 普通文本模式先转义，再复用同一套正则引擎，两种模式逻辑完全一致
    let pattern = if use_regex {
        keyword.to_string()
    } else {
        regex::escape(keyword)
    };
    let matcher = regex::RegexBuilder::new(&pattern)
        .case_insensitive(!case_sensitive)
        .build()
        .map_err(|e| format!("正则表达式无效：{e}"))?;

    // 结果、文件数、单文件体积三重上限：避免超大工作区把搜索拖到不可用
    const MAX_HITS: usize = 500;
    const MAX_FILES: usize = 20_000;
    const MAX_FILE_SIZE: u64 = 2 * 1024 * 1024;

    let mut hits = Vec::new();
    let mut queue = std::collections::VecDeque::from([start]);
    let mut scanned = 0usize;

    while let Some(dir) = queue.pop_front() {
        let Ok(reader) = fs::read_dir(&dir) else {
            continue;
        };
        for item in reader.flatten() {
            if hits.len() >= MAX_HITS || scanned >= MAX_FILES {
                break;
            }
            let Ok(file_type) = item.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            let name = item.file_name().to_string_lossy().to_string();
            if file_type.is_dir() {
                if !IGNORED_DIRS.contains(&name.as_str()) {
                    queue.push_back(item.path());
                }
                continue;
            }

            scanned += 1;
            let Ok(meta) = item.metadata() else {
                continue;
            };
            if meta.len() > MAX_FILE_SIZE {
                continue;
            }
            let Ok(bytes) = fs::read(item.path()) else {
                continue;
            };
            // 含 NUL 字节的文件按二进制处理，直接跳过
            if bytes.iter().take(8192).any(|b| *b == 0) {
                continue;
            }
            let Ok((content, _, _)) = decode(&bytes) else {
                continue;
            };

            let path = display_path(&item.path());
            for (index, raw) in content.split('\n').enumerate() {
                let text = raw.trim_end_matches('\r');
                if !matcher.is_match(text) {
                    continue;
                }
                hits.push(ContentHit {
                    path: path.clone(),
                    name: name.clone(),
                    line: index as u32 + 1,
                    // 超长行只保留前 240 个字符，避免单条结果占满整个面板
                    text: text.trim().chars().take(240).collect(),
                });
                if hits.len() >= MAX_HITS {
                    break;
                }
            }
        }
        if hits.len() >= MAX_HITS || scanned >= MAX_FILES {
            break;
        }
    }

    hits.sort_by(|a, b| a.path.cmp(&b.path).then_with(|| a.line.cmp(&b.line)));
    Ok(hits)
}

/// 让用户在原生对话框里选择一个文件夹作为工作区
#[tauri::command]
pub async fn pick_open_folder(app: tauri::AppHandle) -> Result<Option<String>, String> {    use tauri_plugin_dialog::DialogExt;

    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .set_title("选择要浏览的文件夹")
            .blocking_pick_folder()
    })
    .await
    .map_err(|e| format!("对话框线程异常：{e}"))?;

    Ok(picked
        .and_then(|f| f.into_path().ok())
        .map(|p| display_path(&p)))
}

/// 文本解码（BOM / UTF-8 / 自动探测 GBK 等）；git 版本内容对比也复用它
pub(crate) fn decode(bytes: &[u8]) -> Result<(String, String, bool), String> {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let text = String::from_utf8(bytes[3..].to_vec())
            .map_err(|_| "UTF-8 BOM 文件无法按 UTF-8 解码".to_string())?;
        return Ok((text, "UTF-8".to_string(), true));
    }

    if let Ok(text) = std::str::from_utf8(bytes) {
        return Ok((text.to_string(), "UTF-8".to_string(), false));
    }

    let mut detector = EncodingDetector::new();
    detector.feed(bytes, true);
    let mut enc = detector.guess(None, true);
    if enc == encoding_rs::WINDOWS_1252 {
        enc = GBK;
    }

    let (text, _, _) = enc.decode(bytes);
    let name = if enc == GBK {
        "GBK"
    } else if enc == GB18030 {
        "GB18030"
    } else if enc == UTF_8 {
        "UTF-8"
    } else {
        enc.name()
    };
    Ok((text.into_owned(), name.to_string(), false))
}

/// `allow_large` 为 true 表示用户已确认接受超限打开，此时跳过体积拦截
#[tauri::command]
pub fn read_file(path: String, allow_large: Option<bool>) -> Result<FilePayload, String> {
    let p = PathBuf::from(&path);
    let meta = fs::metadata(&p).map_err(|e| format!("无法读取文件：{e}"))?;
    if meta.is_dir() {
        return Err("目标是目录，无法作为文本打开".to_string());
    }
    guard_text_size(meta.len(), allow_large.unwrap_or(false))?;

    let bytes = fs::read(&p).map_err(|e| format!("无法读取文件：{e}"))?;
    if bytes.iter().take(8192).any(|b| *b == 0) {
        return Err("二进制文件，无法以文本方式打开".to_string());
    }

    let (content, encoding, has_bom) = decode(&bytes)?;

    let crlf = content.matches("\r\n").count();
    let eol = if crlf > 0 { "CRLF" } else { "LF" };
    let normalized = content.replace("\r\n", "\n").replace('\r', "\n");

    Ok(FilePayload {
        path: display_path(&p),
        content: normalized,
        encoding,
        eol: eol.to_string(),
        has_bom,
        mtime: mtime_ms(&meta),
        size: meta.len(),
    })
}

/// 按用户指定的编码重新解码文本文件：自动探测偶尔会把 GBK 认成别的编码，
/// 状态栏切换编码后需要一条"强制按此编码读取"的路径。
#[tauri::command]
pub fn read_file_with_encoding(
    path: String,
    encoding: String,
    allow_large: Option<bool>,
) -> Result<FilePayload, String> {
    let p = PathBuf::from(&path);
    let meta = fs::metadata(&p).map_err(|e| format!("无法读取文件：{e}"))?;
    if meta.is_dir() {
        return Err("目标是目录，无法作为文本打开".to_string());
    }
    guard_text_size(meta.len(), allow_large.unwrap_or(false))?;

    let bytes = fs::read(&p).map_err(|e| format!("无法读取文件：{e}"))?;
    if bytes.iter().take(8192).any(|b| *b == 0) {
        return Err("二进制文件，无法以文本方式打开".to_string());
    }

    let (raw, has_bom) = if encoding == "UTF-8" {
        if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
            let text = String::from_utf8(bytes[3..].to_vec())
                .map_err(|_| "文件不是有效的 UTF-8 编码".to_string())?;
            (text, true)
        } else {
            let text = String::from_utf8(bytes)
                .map_err(|_| "文件不是有效的 UTF-8 编码，可尝试 GBK".to_string())?;
            (text, false)
        }
    } else {
        let codec = match encoding.as_str() {
            "GBK" => GBK,
            "GB18030" => GB18030,
            other => return Err(format!("不支持的编码：{other}")),
        };
        let (text, _, _) = codec.decode(&bytes);
        (text.into_owned(), false)
    };

    let crlf = raw.matches("\r\n").count();
    let eol = if crlf > 0 { "CRLF" } else { "LF" };
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");

    Ok(FilePayload {
        path: display_path(&p),
        content: normalized,
        encoding,
        eol: eol.to_string(),
        has_bom,
        mtime: mtime_ms(&meta),
        size: meta.len(),
    })
}

/// 大文件分块读取结果：content 是 [start, end) 区间内的完整行
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkPayload {
    pub content: String,
    pub start: u64,
    pub end: u64,
    pub total: u64,
    pub encoding: String,
    pub eof: bool,
}

/// 大文件只读浏览的默认块大小：再大前端渲染慢，太小翻页太频繁
const CHUNK_SIZE: u64 = 512 * 1024;

/// 从块内最后一个换行截断；没有换行时按 UTF-8 字符边界回退，避免切出乱码
fn chunk_cut(buf: &[u8]) -> usize {
    if let Some(pos) = buf.iter().rposition(|b| *b == b'\n') {
        return pos + 1;
    }
    let mut end = buf.len();
    let floor = end.saturating_sub(3);
    while end > floor && (buf[end - 1] & 0xC0) == 0x80 {
        end -= 1;
    }
    end
}

/// 按文件开头 64 KB 探测编码：大文件逐块探测既慢，样本太少也容易误判
fn detect_chunk_encoding(file: &mut fs::File) -> Result<&'static encoding_rs::Encoding, String> {
    let mut sample = vec![0u8; 64 * 1024];
    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("无法读取文件：{e}"))?;
    let read = file
        .read(&mut sample)
        .map_err(|e| format!("无法读取文件：{e}"))?;
    sample.truncate(read);
    if sample.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return Ok(UTF_8);
    }
    // 样本末尾可能被截断，去掉最多 3 字节再判断，避免把正常 UTF-8 误判成 GBK
    let is_utf8 = (0..=3).any(|back| {
        let len = sample.len().saturating_sub(back);
        std::str::from_utf8(&sample[..len]).is_ok()
    });
    if is_utf8 {
        return Ok(UTF_8);
    }
    let mut detector = EncodingDetector::new();
    detector.feed(&sample, true);
    let mut enc = detector.guess(None, true);
    if enc == encoding_rs::WINDOWS_1252 {
        enc = GBK;
    }
    Ok(enc)
}

fn encoding_label(enc: &'static encoding_rs::Encoding) -> String {
    if enc == GBK {
        "GBK".to_string()
    } else if enc == GB18030 {
        "GB18030".to_string()
    } else if enc == UTF_8 {
        "UTF-8".to_string()
    } else {
        enc.name().to_string()
    }
}

/// 超大文本只读浏览：按块返回完整行，避免整份读入内存与 IPC 传输。
/// offset 由前端按百分比估算，这里会向前回退到行首，保证不会从半行开始。
#[tauri::command]
pub fn read_file_chunk(
    path: String,
    offset: u64,
    max_bytes: Option<u64>,
) -> Result<ChunkPayload, String> {
    let p = PathBuf::from(&path);
    let meta = fs::metadata(&p).map_err(|e| format!("无法读取文件：{e}"))?;
    if meta.is_dir() {
        return Err("目标是目录，无法作为文本打开".to_string());
    }
    let total = meta.len();
    let chunk = max_bytes
        .unwrap_or(CHUNK_SIZE)
        .clamp(64 * 1024, 8 * 1024 * 1024);

    let mut file = fs::File::open(&p).map_err(|e| format!("无法读取文件：{e}"))?;
    let encoding = detect_chunk_encoding(&mut file)?;
    let label = encoding_label(encoding);

    let offset = offset.min(total);
    let mut start = offset;
    // 首块跳过 UTF-8 BOM，避免正文开头多出不可见字符
    if offset == 0 && total >= 3 {
        let mut bom = [0u8; 3];
        file.seek(SeekFrom::Start(0))
            .map_err(|e| format!("无法读取文件：{e}"))?;
        if file.read_exact(&mut bom).is_ok() && bom == [0xEF, 0xBB, 0xBF] {
            start = 3;
        }
    }
    // 非首块的 offset 可能落在行中间，往回最多 64 KB 定位到行首
    if offset > 0 {
        let back = start.min(64 * 1024);
        let from = start - back;
        let mut prefix = vec![0u8; back as usize];
        file.seek(SeekFrom::Start(from))
            .map_err(|e| format!("无法读取文件：{e}"))?;
        let read = file
            .read(&mut prefix)
            .map_err(|e| format!("无法读取文件：{e}"))?;
        prefix.truncate(read);
        if let Some(pos) = prefix.iter().rposition(|b| *b == b'\n') {
            start = from + pos as u64 + 1;
        }
    }

    if start >= total {
        return Ok(ChunkPayload {
            content: String::new(),
            start: total,
            end: total,
            total,
            encoding: label,
            eof: true,
        });
    }

    file.seek(SeekFrom::Start(start))
        .map_err(|e| format!("无法读取文件：{e}"))?;
    let mut buf = vec![0u8; chunk as usize];
    let read = file
        .read(&mut buf)
        .map_err(|e| format!("无法读取文件：{e}"))?;
    buf.truncate(read);
    // 后面还有内容时才需要对齐行尾；已经读到文件末尾就整块返回
    if start + (read as u64) < total {
        let cut = chunk_cut(&buf);
        buf.truncate(cut);
    }
    let end = start + buf.len() as u64;

    let content = if encoding == UTF_8 {
        String::from_utf8_lossy(&buf).into_owned()
    } else {
        let (text, _, _) = encoding.decode(&buf);
        text.into_owned()
    };

    Ok(ChunkPayload {
        content,
        start,
        end,
        total,
        encoding: label,
        eof: end >= total,
    })
}

/// 大文件全文搜索命中：offset 是行首字节位置，前端据此跳到对应分块
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchHit {
    pub line: u32,
    pub offset: u64,
    pub text: String,
}

/// 分块搜索的一段结果：hits 为本段命中，nextOffset 是下一段起点（行首）
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSearchRange {
    pub hits: Vec<FileSearchHit>,
    pub next_offset: u64,
    /// 本段实际扫描的行数，前端用它累计绝对行号
    pub line_count: u32,
    pub eof: bool,
}

/// 单文件分段搜索：每次只扫一段（默认 8 MB），前端逐段调用实现懒加载。
/// offset 必须是行首（上一次返回的 nextOffset），line_start 是本段之前的行数。
#[tauri::command]
pub async fn search_in_file_range(
    path: String,
    query: String,
    offset: u64,
    line_start: u32,
    max_bytes: Option<u64>,
    max_hits: Option<usize>,
) -> Result<FileSearchRange, String> {
    // GB 级文件扫描是 CPU + IO 密集操作，放到阻塞线程池，避免卡住主线程
    tauri::async_runtime::spawn_blocking(move || {
        search_range_blocking(&path, &query, offset, line_start, max_bytes, max_hits)
    })
    .await
    .map_err(|e| format!("搜索线程异常：{e}"))?
}

fn search_range_blocking(
    path: &str,
    query: &str,
    offset: u64,
    line_start: u32,
    max_bytes: Option<u64>,
    max_hits: Option<usize>,
) -> Result<FileSearchRange, String> {
    let needle = query.trim();
    let total = fs::metadata(path)
        .map_err(|e| format!("无法读取文件：{e}"))?
        .len();
    let start = offset.min(total);
    if needle.is_empty() || start >= total {
        return Ok(FileSearchRange {
            hits: Vec::new(),
            next_offset: total,
            line_count: 0,
            eof: true,
        });
    }

    let limit_bytes = max_bytes
        .unwrap_or(8 * 1024 * 1024)
        .clamp(256 * 1024, 64 * 1024 * 1024);
    let hit_limit = max_hits.unwrap_or(1000).clamp(1, 5000);
    let lowered = needle.to_lowercase();

    let mut file = fs::File::open(path).map_err(|e| format!("无法读取文件：{e}"))?;
    let encoding = detect_chunk_encoding(&mut file)?;
    file.seek(SeekFrom::Start(start))
        .map_err(|e| format!("无法读取文件：{e}"))?;
    let mut reader = std::io::BufReader::new(file);

    let mut hits = Vec::new();
    let mut pos = start;
    let mut lines = 0u32;
    let mut line = Vec::new();
    let mut eof = false;
    while pos < total {
        line.clear();
        let read = reader
            .read_until(b'\n', &mut line)
            .map_err(|e| format!("读取文件失败：{e}"))?;
        if read == 0 {
            eof = true;
            break;
        }
        lines += 1;
        let decoded = if encoding == UTF_8 {
            String::from_utf8_lossy(&line).into_owned()
        } else {
            encoding.decode(&line).0.into_owned()
        };
        // 先做原样包含判断，命中不了再转小写比较，减少大文件的行转换开销
        let matched = decoded.contains(needle) || decoded.to_lowercase().contains(&lowered);
        if matched {
            hits.push(FileSearchHit {
                line: line_start + lines,
                offset: pos,
                text: decoded.trim_end().chars().take(240).collect(),
            });
        }
        pos += read as u64;
        // 命中够了或本段字节数达标就停，剩余部分交给下一次调用
        if hits.len() >= hit_limit || pos - start >= limit_bytes {
            break;
        }
    }
    if pos >= total {
        eof = true;
    }

    Ok(FileSearchRange {
        hits,
        next_offset: pos,
        line_count: lines,
        eof,
    })
}

#[tauri::command]
pub fn save_file(
    path: String,
    content: String,
    encoding: String,
    eol: String,
    has_bom: bool,
    expected_mtime: u64,
) -> Result<SaveResult, String> {
    let p = PathBuf::from(&path);
    let meta = fs::metadata(&p).map_err(|e| format!("无法写入目标文件：{e}"))?;

    if expected_mtime != 0 && mtime_ms(&meta) != expected_mtime {
        return Err(EXTERNAL_MODIFIED.to_string());
    }

    let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
    let text = if eol == "CRLF" {
        normalized.replace('\n', "\r\n")
    } else {
        normalized
    };

    let mut bytes = match encoding.as_str() {
        "GBK" => GBK.encode(&text).0.into_owned(),
        "GB18030" => GB18030.encode(&text).0.into_owned(),
        _ => text.into_bytes(),
    };
    if has_bom && encoding == "UTF-8" {
        bytes.insert(0, 0xEF);
        bytes.insert(1, 0xBB);
        bytes.insert(2, 0xBF);
    }

    let dir = p
        .parent()
        .ok_or_else(|| "目标路径没有上级目录".to_string())?;

    // 系统保护目录（如 hosts 所在的 etc）普通权限连临时文件都建不了，
    // 此时降级为直接写目标文件；仍被拒绝时给出可操作的提示
    const PERMISSION_HINT: &str =
        "该目录受系统保护，普通权限无法保存：请以管理员身份运行 fEditor，\
         或把内容另存到其他位置后再手动替换。";

    match tempfile::Builder::new()
        .prefix(".file-editor-")
        .tempfile_in(dir)
    {
        Ok(mut tmp) => {
            (|| -> Result<(), String> {
                tmp.write_all(&bytes)
                    .map_err(|e| format!("写入临时文件失败：{e}"))?;
                tmp.as_file()
                    .sync_all()
                    .map_err(|e| format!("落盘失败：{e}"))?;

                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mode = fs::metadata(&p)
                        .map(|m| m.permissions().mode())
                        .unwrap_or(0o644);
                    let _ = fs::set_permissions(tmp.path(), fs::Permissions::from_mode(mode));
                }

                tmp.persist(&p).map_err(|e| format!("原子替换失败：{e}"))?;
                Ok(())
            })()?;
        }
        // 临时文件建不了时降级：目录可能只禁新建、文件本身可写，直接覆盖试试
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            if fs::write(&p, &bytes).is_err() {
                return Err(PERMISSION_HINT.to_string());
            }
        }
        Err(e) => return Err(format!("无法创建临时文件：{e}")),
    };

    let new_meta = fs::metadata(&p).map_err(|e| format!("写入后读取状态失败：{e}"))?;
    Ok(SaveResult {
        mtime: mtime_ms(&new_meta),
        size: new_meta.len(),
    })
}

#[tauri::command]
pub fn path_exists(path: String) -> bool {
    Path::new(&path).exists()
}

/// 校验用户输入的文件名：只允许单层名称，避免通过 .. 或分隔符逃出父目录
fn validate_name(name: &str) -> Result<&str, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("名称不能为空".to_string());
    }
    if trimmed == "." || trimmed == ".." || trimmed.contains(['/', '\\']) {
        return Err("名称不能包含路径分隔符".to_string());
    }
    if trimmed.chars().any(|c| matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*')) {
        return Err("名称包含 Windows 不允许的字符".to_string());
    }
    Ok(trimmed)
}

/// 在指定目录下新建空文件或文件夹，路径必须位于当前工作区内
#[tauri::command]
pub fn create_entry(
    state: State<'_, AppState>,
    parent: String,
    name: String,
    is_dir: bool,
) -> Result<String, String> {
    let dir = resolve_inside_root(&state, &parent)?;
    if !dir.is_dir() {
        return Err("目标不是文件夹".to_string());
    }
    let name = validate_name(&name)?;
    let target = dir.join(name);
    if target.exists() {
        return Err("同名文件或文件夹已存在".to_string());
    }
    if is_dir {
        fs::create_dir(&target).map_err(|e| format!("新建文件夹失败：{e}"))?;
    } else {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|e| format!("新建文件失败：{e}"))?;
    }
    Ok(display_path(&target))
}

#[tauri::command]
pub fn rename_entry(
    state: State<'_, AppState>,
    path: String,
    new_name: String,
) -> Result<String, String> {
    let source = resolve_inside_root(&state, &path)?;
    if source == lock_root(&state)? {
        return Err("不能重命名工作区根目录".to_string());
    }
    let name = validate_name(&new_name)?;
    let parent = source
        .parent()
        .ok_or_else(|| "目标没有上级目录".to_string())?;
    let target = parent.join(name);
    if target.exists() {
        return Err("同名文件或文件夹已存在".to_string());
    }
    fs::rename(&source, &target).map_err(|e| format!("重命名失败：{e}"))?;
    Ok(display_path(&target))
}

/// 永久删除文件或目录（目录连同子内容一起删除），前端负责二次确认
#[tauri::command]
pub fn delete_entry(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let target = resolve_inside_root(&state, &path)?;
    if target == lock_root(&state)? {
        return Err("不能删除工作区根目录".to_string());
    }
    if target.is_dir() {
        fs::remove_dir_all(&target).map_err(|e| format!("删除文件夹失败：{e}"))?;
    } else {
        fs::remove_file(&target).map_err(|e| format!("删除文件失败：{e}"))?;
    }
    Ok(())
}

/// 手写 base64 编码，避免为此新增 crate 依赖。
fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);

    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = chunk.get(1).copied();
        let b2 = chunk.get(2).copied();

        out.push(TABLE[(b0 >> 2) as usize] as char);
        out.push(TABLE[((b0 & 0b11) << 4 | b1.unwrap_or(0) >> 4) as usize] as char);
        out.push(match b1 {
            Some(v) => TABLE[((v & 0b1111) << 2 | b2.unwrap_or(0) >> 6) as usize] as char,
            None => '=',
        });
        out.push(match b2 {
            Some(v) => TABLE[(v & 0b111111) as usize] as char,
            None => '=',
        });
    }
    out
}

/// 读取二进制文件并返回 base64，供前端拼 data URI 展示本地图片，
/// 以及把 PDF / Word 交给前端库解析。`limit` 允许调用方放宽体积上限。
///
/// `root` 用于 Markdown 内嵌资源：路径来自文档内容而非用户选择，
/// 传了 root 就只允许读取该目录内的文件，防止恶意文档把任意本地文件
/// 用 `../` 或绝对路径读进页面。
#[tauri::command]
pub fn read_file_base64(
    path: String,
    limit: Option<u64>,
    root: Option<String>,
) -> Result<String, String> {
    let p = PathBuf::from(&path);
    let p = match root {
        Some(base) => {
            let base =
                fs::canonicalize(&base).map_err(|_| "基准目录不存在或无法访问".to_string())?;
            let target =
                fs::canonicalize(&p).map_err(|e| format!("无法读取文件：{e}"))?;
            if !target.starts_with(&base) {
                return Err("禁止读取文档目录之外的文件".to_string());
            }
            target
        }
        None => p,
    };
    let meta = fs::metadata(&p).map_err(|e| format!("无法读取文件：{e}"))?;
    if meta.is_dir() {
        return Err("目标是目录，无法读取".to_string());
    }
    let max = limit.unwrap_or(MAX_BINARY_SIZE).min(200 * 1024 * 1024);
    if meta.len() > max {
        return Err(format!(
            "文件超过 {} MB，已拒绝读取",
            max / (1024 * 1024)
        ));
    }

    let bytes = fs::read(&p).map_err(|e| format!("无法读取文件：{e}"))?;
    Ok(encode_base64(&bytes))
}

/// 手写 base64 解码，与 encode_base64 配对使用；
/// 前端粘贴图片时从剪贴板拿到的是 data URL，去掉前缀后走这里还原字节。
/// 截图标注合成后的 PNG 也用同一条路径传给后端。
pub(crate) fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    fn value(byte: u8) -> Option<u8> {
        match byte {
            b'A'..=b'Z' => Some(byte - b'A'),
            b'a'..=b'z' => Some(byte - b'a' + 26),
            b'0'..=b'9' => Some(byte - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let mut out = Vec::with_capacity(input.len() / 4 * 3);
    let mut acc: u32 = 0;
    let mut bits = 0u32;
    for byte in input.bytes() {
        // 忽略换行与补齐符，兼容带格式化的 base64
        if byte == b'=' || byte.is_ascii_whitespace() {
            continue;
        }
        let v = value(byte).ok_or_else(|| "图片数据格式无效".to_string())?;
        acc = (acc << 6) | v as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Ok(out)
}

/// 保存 Markdown 粘贴/拖入的图片到指定目录（通常是文档同级的 assets）。
/// 基础名与扩展名由前端给出，同名时自动追加 -1、-2，避免覆盖已有图片。
#[tauri::command]
pub fn save_asset(
    dir: String,
    base_name: String,
    ext: String,
    base64: String,
) -> Result<String, String> {
    let dir_path = PathBuf::from(&dir);
    fs::create_dir_all(&dir_path).map_err(|e| format!("创建目录失败：{e}"))?;

    // 只保留文件名安全字符，防止调用方传入 ../ 或路径分隔符把文件写到目录外
    let base: String = base_name
        .chars()
        .filter(|c| c.is_alphanumeric() || matches!(c, '-' | '_'))
        .take(64)
        .collect();
    let extension: String = ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    let base = if base.is_empty() { "image".to_string() } else { base };
    let extension = if extension.is_empty() { "png".to_string() } else { extension };

    let bytes = decode_base64(&base64)?;
    if bytes.len() as u64 > MAX_BINARY_SIZE {
        return Err(format!(
            "图片超过 {} MB，已拒绝保存",
            MAX_BINARY_SIZE / (1024 * 1024)
        ));
    }

    let mut candidate = dir_path.join(format!("{base}.{extension}"));
    let mut index = 1;
    while candidate.exists() {
        candidate = dir_path.join(format!("{base}-{index}.{extension}"));
        index += 1;
    }
    fs::write(&candidate, bytes).map_err(|e| format!("写入图片失败：{e}"))?;
    Ok(display_path(&candidate))
}

/// 从命令行参数中提取要打开的文件；带 `-` 前缀的按标志位跳过。
/// 单实例插件转交第二实例参数时也走这里，保持与启动时一致的行为。
pub fn files_from_args(args: &[String]) -> Vec<String> {
    args.iter()
        .filter(|arg| !arg.starts_with('-'))
        .filter(|arg| Path::new(arg).is_file())
        .map(|arg| arg.replace('\\', "/"))
        .collect()
}

/// 从命令行参数中提取目录：资源管理器在文件夹/空白处右键时用 `%1` / `%V`
/// 传入点击位置，启动时用它作为工作区根目录，而不是回到上次的文件夹。
pub fn dir_from_args(args: &[String]) -> Option<String> {
    args.iter()
        .filter(|arg| !arg.starts_with('-'))
        .find_map(|arg| {
            let path = Path::new(arg);
            if !path.is_dir() {
                return None;
            }
            let canonical = fs::canonicalize(path).ok()?;
            Some(display_path(&canonical))
        })
}

#[tauri::command]
pub fn cli_files() -> Vec<String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    files_from_args(&args)
}

#[tauri::command]
pub fn cli_dir() -> Option<String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    dir_from_args(&args)
}

/// 播放器用的同目录音频列表：按文件名排序，供「顺序播放 / 列表循环」找下一首。
/// 扩展名与前端 tabs.rs 的音频判定保持一致，避免列出播不了的文件。
const AUDIO_EXTENSIONS: &[&str] = &["mp3", "m4a", "wav", "aac", "flac"];
const PDF_EXTENSIONS: &[&str] = &["pdf"];

/// 同目录按扩展名筛选文件，忽略大小写并按文件名排序
fn list_siblings(path: &str, extensions: &[&str]) -> Vec<String> {
    let Some(dir) = Path::new(path).parent() else {
        return Vec::new();
    };
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|item| item.is_file())
        .filter(|item| {
            item.extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| extensions.iter().any(|known| ext.eq_ignore_ascii_case(known)))
                .unwrap_or(false)
        })
        .collect();
    // 忽略大小写的文件名排序，和资源管理器里的观感一致
    files.sort_by_key(|item| {
        item.file_name()
            .map(|name| name.to_string_lossy().to_lowercase())
            .unwrap_or_default()
    });
    files.iter().map(|item| display_path(item)).collect()
}

#[tauri::command]
pub fn list_audio_siblings(path: String) -> Vec<String> {
    list_siblings(&path, AUDIO_EXTENSIONS)
}

/// 同名 PDF：音频预览只与同目录、同文件名的 PDF 同步
#[tauri::command]
pub fn find_same_stem_pdf(path: String) -> Option<String> {
    let stem = Path::new(&path).file_stem()?.to_string_lossy().to_lowercase();
    list_siblings(&path, PDF_EXTENSIONS)
        .into_iter()
        .find(|candidate| {
            Path::new(candidate)
                .file_stem()
                .map(|value| value.to_string_lossy().to_lowercase() == stem)
                .unwrap_or(false)
        })
}

#[derive(Serialize)]
pub struct LyricPayload {
    pub path: String,
    pub content: String,
}

/// 音频歌词查找：优先当前目录的同名 .lrc，其次最多两层子目录。
/// 找不到返回 None，前端据此不显示歌词区域。
#[tauri::command]
pub fn find_lyrics(path: String) -> Option<LyricPayload> {
    let audio = Path::new(&path);
    let stem = audio.file_stem()?.to_string_lossy().to_lowercase();
    let dir = audio.parent()?;

    let mut found: Vec<PathBuf> = Vec::new();
    let mut visited = 0usize;
    collect_lrc_files(dir, &stem, 0, &mut visited, &mut found);
    // 同目录优先，其次层级更浅；最后按路径排序保证结果稳定
    found.sort_by_key(|item| {
        (
            item.components().count(),
            item.to_string_lossy().to_lowercase(),
        )
    });
    let target = found.into_iter().next()?;

    // 歌词是纯文本，超过 2 MB 基本可以判定不是正常歌词
    let bytes = fs::read(&target).ok()?;
    if bytes.len() > 2 * 1024 * 1024 {
        return None;
    }
    let (content, _, _) = decode(&bytes).ok()?;
    Some(LyricPayload {
        path: display_path(&target),
        content,
    })
}

/// 递归收集同名歌词；限制深度与目录数，避免在超大音乐库上长时间扫描
fn collect_lrc_files(
    dir: &Path,
    stem: &str,
    depth: usize,
    visited: &mut usize,
    out: &mut Vec<PathBuf>,
) {
    if depth > 2 || *visited >= 300 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    *visited += 1;

    let mut subdirs: Vec<PathBuf> = Vec::new();
    for entry in entries.filter_map(|item| item.ok()) {
        let item = entry.path();
        if item.is_dir() {
            // 跳过隐藏目录，避免扫描无关内容
            let hidden = item
                .file_name()
                .map(|name| name.to_string_lossy().starts_with('.'))
                .unwrap_or(false);
            if !hidden {
                subdirs.push(item);
            }
            continue;
        }
        let is_lrc = item
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("lrc"))
            .unwrap_or(false);
        if !is_lrc {
            continue;
        }
        let same_name = item
            .file_stem()
            .map(|name| name.to_string_lossy().to_lowercase() == stem)
            .unwrap_or(false);
        if same_name {
            out.push(item);
        }
    }

    for sub in subdirs {
        collect_lrc_files(&sub, stem, depth + 1, visited, out);
    }
}

#[tauri::command]
pub async fn pick_open_files(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let picked = tauri::async_runtime::spawn_blocking(move || {
        app.dialog()
            .file()
            .add_filter("支持的格式", OPEN_EXTENSIONS)
            .add_filter("所有文件", &["*"])
            .blocking_pick_files()
    })
    .await
    .map_err(|e| format!("对话框线程异常：{e}"))?;

    Ok(picked
        .unwrap_or_default()
        .into_iter()
        .filter_map(|f| f.into_path().ok())
        .map(|p| display_path(&p))
        .collect())
}

/// 保存对话框；filters 可选，图片导出等场景需要按扩展名过滤（文本保存也有默认过滤）
#[tauri::command]
pub async fn pick_save_path(
    app: tauri::AppHandle,
    default_name: String,
    filter_name: Option<String>,
    filter_extensions: Option<Vec<String>>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    let picked = tauri::async_runtime::spawn_blocking(move || {
        let builder = app.dialog().file().set_file_name(&default_name);
        let builder = if let (Some(name), Some(exts)) = (filter_name, filter_extensions) {
            // add_filter 要 &[&str]，把 String 列表借出一层引用
            let ext_refs: Vec<&str> = exts.iter().map(String::as_str).collect();
            builder.add_filter(&name, &ext_refs)
        } else {
            builder.add_filter("文本文件", TEXT_EXTENSIONS)
        };
        builder.blocking_save_file()
    })
    .await
    .map_err(|e| format!("对话框线程异常：{e}"))?;

    Ok(picked
        .and_then(|f| f.into_path().ok())
        .map(|p| display_path(&p)))
}

/// 把前端生成的 base64 数据写到指定路径（SVG 导出 PNG 等场景，路径已由保存对话框确认）
#[tauri::command]
pub fn write_file_base64(path: String, base64: String) -> Result<String, String> {
    let bytes = decode_base64(&base64)?;
    let target = PathBuf::from(&path);
    fs::write(&target, bytes).map_err(|e| format!("写入 {} 失败：{e}", target.display()))?;
    Ok(display_path(&target))
}

/// 把前端采集的启动分段计时写到本地缓存目录，供排查启动性能时查看
#[tauri::command]
pub fn write_startup_log(content: String) -> Result<String, String> {
    // Windows 用 LOCALAPPDATA；macOS / Linux 没有这个变量，退回系统临时目录，
    // 否则非 Windows 平台每次启动都会静默失败
    let dir = match std::env::var("LOCALAPPDATA") {
        Ok(base) => Path::new(&base).join("fEditor"),
        Err(_) => std::env::temp_dir().join("fEditor"),
    };
    fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败：{e}"))?;
    let path = dir.join("startup.log");
    fs::write(&path, content).map_err(|e| format!("写入 {} 失败：{e}", path.display()))?;
    Ok(display_path(&path))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sorted(names: &[&str]) -> Vec<String> {
        let mut list: Vec<String> = names.iter().map(|s| s.to_string()).collect();
        list.sort_by(|a, b| natural_cmp(a, b));
        list
    }

    #[test]
    fn natural_order_compares_numbers_by_value() {
        assert_eq!(
            sorted(&["10.md", "2.md", "1.md"]),
            vec!["1.md", "2.md", "10.md"]
        );
        assert_eq!(
            sorted(&["第10章.md", "第2章.md", "第1章.md"]),
            vec!["第1章.md", "第2章.md", "第10章.md"]
        );
    }

    #[test]
    fn natural_order_ignores_case_and_leading_zeros() {
        assert_eq!(sorted(&["b.md", "A.md"]), vec!["A.md", "b.md"]);
        assert_eq!(sorted(&["007.md", "8.md"]), vec!["007.md", "8.md"]);
    }
}
