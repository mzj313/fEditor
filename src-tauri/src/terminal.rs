use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::fs_service;

/// 一个 PTY 会话：master 负责读取/尺寸调整，writer 负责写入，child 用于终止进程。
/// 三者必须一起持有，drop 时由 portable-pty 负责释放对应句柄。
struct Session {
    master: Box<dyn portable_pty::MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    child: Box<dyn portable_pty::Child + Send + Sync>,
}

#[derive(Default)]
pub struct TerminalState {
    sessions: Mutex<HashMap<u32, Session>>,
    seq: AtomicU32,
}

#[derive(Clone, Serialize)]
struct OutputPayload {
    id: u32,
    /// 直接传原始字节，前端按 Uint8Array 交给 xterm，
    /// 避免在这里做编码转换导致中文输出乱码
    data: Vec<u8>,
}

#[derive(Clone, Serialize)]
pub struct GitRepoInfo {
    /// 仓库根目录，用于确认该路径确实处于 git 托管下
    root: String,
}

#[derive(Serialize)]
pub struct OpenedTerminal {
    id: u32,
    /// 返回 shell 名称，前端据此决定切换目录的命令写法
    shell: String,
}

/// 优先 pwsh（PowerShell 7，默认 UTF-8），退回 Windows PowerShell，最后用 cmd。
#[cfg(windows)]
fn pick_shell() -> (String, Vec<String>) {
    if std::process::Command::new("pwsh")
        .arg("-NoLogo")
        .arg("-Command")
        .arg("exit 0")
        .output()
        .map(|out| out.status.success())
        .unwrap_or(false)
    {
        return (
            "pwsh".to_string(),
            vec![
                "-NoLogo".into(),
                "-NoExit".into(),
                "-Command".into(),
                "[Console]::OutputEncoding=[Console]::InputEncoding=[System.Text.Encoding]::UTF8".into(),
            ],
        );
    }
    let ps = std::path::Path::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");
    if ps.exists() {
        return (
            ps.to_string_lossy().to_string(),
            vec![
                "-NoLogo".into(),
                "-NoExit".into(),
                "-Command".into(),
                "chcp 65001 > $null; [Console]::OutputEncoding=[Console]::InputEncoding=[System.Text.Encoding]::UTF8".into(),
            ],
        );
    }
    ("cmd.exe".to_string(), vec!["/K".into(), "chcp 65001 > nul".into()])
}

/// macOS / Linux：用登录 shell，保证 PATH 来自用户配置（Homebrew、nvm 等）。
/// 优先 $SHELL，取不到时退回 zsh（macOS 默认），再退回 bash。
#[cfg(not(windows))]
fn pick_shell() -> (String, Vec<String>) {
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|value| !value.is_empty() && std::path::Path::new(value).exists())
        .or_else(|| {
            ["/bin/zsh", "/bin/bash"]
                .into_iter()
                .find(|value| std::path::Path::new(value).exists())
                .map(str::to_string)
        })
        .unwrap_or_else(|| "/bin/sh".to_string());
    (shell, vec!["-l".into()])
}

#[tauri::command]
pub fn terminal_open(
    app: AppHandle,
    state: State<'_, TerminalState>,
    cwd: String,
) -> Result<OpenedTerminal, String> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: 20,
            cols: 100,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| format!("创建终端失败：{error}"))?;

    let (shell, args) = pick_shell();
    let mut command = CommandBuilder::new(&shell);
    for arg in args {
        command.arg(arg);
    }
    command.env("TERM", "xterm-256color");
    if !cwd.is_empty() {
        command.cwd(&cwd);
    }

    let child = pair
        .slave
        .spawn_command(command)
        .map_err(|error| format!("启动终端进程失败：{error}"))?;
    // slave 在 spawn 后即可释放，否则会占住句柄导致读取线程拿不到 EOF
    drop(pair.slave);

    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|error| format!("读取终端输出失败：{error}"))?;
    let writer = pair
        .master
        .take_writer()
        .map_err(|error| format!("连接终端输入失败：{error}"))?;

    let id = state.seq.fetch_add(1, Ordering::SeqCst) + 1;
    {
        let mut sessions = state.sessions.lock().map_err(|_| "终端状态异常")?;
        sessions.insert(
            id,
            Session {
                master: pair.master,
                writer,
                child,
            },
        );
    }

    // 独立线程持续把 PTY 输出推给前端，会话关闭时 read 返回 0 自然退出
    let app_handle = app.clone();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 8192];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(size) => {
                    let payload = OutputPayload {
                        id,
                        data: buffer[..size].to_vec(),
                    };
                    if app_handle.emit("terminal-output", payload).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    Ok(OpenedTerminal { id, shell })
}

#[tauri::command]
pub fn terminal_write(
    state: State<'_, TerminalState>,
    id: u32,
    data: String,
) -> Result<(), String> {
    let mut sessions = state.sessions.lock().map_err(|_| "终端状态异常")?;
    let session = sessions.get_mut(&id).ok_or("终端会话已关闭")?;
    session
        .writer
        .write_all(data.as_bytes())
        .map_err(|error| format!("写入终端失败：{error}"))?;
    session
        .writer
        .flush()
        .map_err(|error| format!("写入终端失败：{error}"))
}

#[tauri::command]
pub fn terminal_resize(
    state: State<'_, TerminalState>,
    id: u32,
    rows: u16,
    cols: u16,
) -> Result<(), String> {
    let sessions = state.sessions.lock().map_err(|_| "终端状态异常")?;
    let session = sessions.get(&id).ok_or("终端会话已关闭")?;
    session
        .master
        .resize(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|error| format!("调整终端尺寸失败：{error}"))
}

#[tauri::command]
pub fn terminal_close(state: State<'_, TerminalState>, id: u32) -> Result<(), String> {
    let mut sessions = state.sessions.lock().map_err(|_| "终端状态异常")?;
    if let Some(mut session) = sessions.remove(&id) {
        let _ = session.child.kill();
    }
    Ok(())
}

#[cfg(windows)]
fn git_command() -> std::process::Command {
    use std::os::windows::process::CommandExt;
    let mut command = std::process::Command::new("git");
    // 后台调用 git 时不要闪黑框
    command.creation_flags(0x0800_0000);
    command
}

#[cfg(not(windows))]
fn git_command() -> std::process::Command {
    std::process::Command::new("git")
}

/// 判断目录是否处于 git 仓库中，返回仓库根目录（不是仓库时返回 None）
#[tauri::command]
pub fn git_repo_info(path: String) -> Result<Option<GitRepoInfo>, String> {
    let output = git_command()
        .arg("-C")
        .arg(&path)
        .args(["rev-parse", "--show-toplevel"])
        .output();

    let Ok(output) = output else {
        // 没装 git 或无法执行时按"非仓库"处理，不影响其它功能
        return Ok(None);
    };
    if !output.status.success() {
        return Ok(None);
    }
    let root = String::from_utf8_lossy(&output.stdout).trim().replace('\\', "/");
    if root.is_empty() {
        return Ok(None);
    }
    Ok(Some(GitRepoInfo { root }))
}

/// 仓库改动清单：git status --porcelain 的原始行（状态码 + 路径），
/// 供前端在 commit 前弹窗展示，让用户确认本次提交会包含哪些文件
#[tauri::command]
pub fn git_status(path: String) -> Result<Vec<String>, String> {
    let output = git_command()
        .arg("-C")
        .arg(&path)
        .args(["status", "--porcelain"])
        .output()
        .map_err(|error| error.to_string())?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(stderr);
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::to_string)
        .collect())
}

/// 文件树着色用的单条状态：绝对路径（正斜杠）+ porcelain 两位状态码
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusEntry {
    pub path: String,
    pub xy: String,
}

/// 整棵仓库的状态快照，root 用于前端把目录聚合限制在仓库范围内
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusReport {
    pub root: String,
    pub entries: Vec<GitStatusEntry>,
}

/// 一次性拿到整个仓库的改动清单（文件树批量着色），
/// 不在仓库中时返回 None，让前端直接清空颜色而不用处理错误
#[tauri::command]
pub fn git_status_map(path: String) -> Result<Option<GitStatusReport>, String> {
    let dir = Path::new(&path);
    let Some(root) = repo_root(dir) else {
        return Ok(None);
    };

    // -z：路径不转义、按 NUL 分隔，中文路径无需还原八进制引号；
    // --untracked-files=all 把未跟踪目录展开成文件，着色才能落到叶子行
    let output = git_command()
        .arg("-C")
        .arg(&root)
        .args(["status", "--porcelain", "-z", "--untracked-files=all"])
        .output()
        .map_err(|error| format!("执行 git 失败：{error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "读取 git 状态失败".to_string()
        } else {
            stderr
        });
    }

    let bytes = output.stdout;
    let root = root.trim_end_matches('/').to_string();
    let mut entries = Vec::new();
    let mut cursor = 0usize;
    while cursor < bytes.len() {
        let Some(offset) = bytes[cursor..].iter().position(|b| *b == 0) else {
            break;
        };
        let record = &bytes[cursor..cursor + offset];
        cursor += offset + 1;
        // 最短是 "XY <path>"；坏数据直接跳过，不让整棵树着色失败
        if record.len() < 4 {
            continue;
        }
        let xy = String::from_utf8_lossy(&record[..2]).to_string();
        let relative = String::from_utf8_lossy(&record[3..]).replace('\\', "/");
        // 重命名/复制会多带一段旧路径（也是 NUL 结尾），需要一起跳过
        if xy.contains('R') || xy.contains('C') {
            match bytes[cursor..].iter().position(|b| *b == 0) {
                Some(extra) => cursor += extra + 1,
                None => cursor = bytes.len(),
            }
        }
        if relative.is_empty() {
            continue;
        }
        // porcelain 的路径相对仓库根，拼回绝对路径供前端直接与树节点比对
        entries.push(GitStatusEntry {
            path: format!("{root}/{relative}"),
            xy,
        });
    }
    Ok(Some(GitStatusReport { root, entries }))
}

/// 对比时允许的最大体积：再大容易把 IPC 和渲染拖垮
const MAX_DIFF_BYTES: u64 = 5 * 1024 * 1024;

/// 某个版本里的文件内容：exists=false 表示该版本里没有这个路径
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBlob {
    pub exists: bool,
    pub content: String,
    pub encoding: String,
    pub binary: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub hash: String,
    pub short: String,
    pub date: String,
    pub author: String,
    pub subject: String,
}

/// 统一成正斜杠，并去掉 Windows canonicalize 可能加上的 \\?\ 前缀
fn native_path(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    text.strip_prefix("//?/")
        .map(|rest| rest.to_string())
        .unwrap_or(text)
}

/// 仓库根目录下的相对路径（git 的 rev:path 只认这种写法）
fn strip_root(root: &str, file: &str) -> Option<String> {
    let root = root.trim_end_matches('/');
    let prefix = file.get(..root.len())?;
    if !prefix.eq_ignore_ascii_case(root) {
        return None;
    }
    file.get(root.len()..)?.strip_prefix('/').map(str::to_string)
}

fn repo_root(dir: &Path) -> Option<String> {
    let output = git_command()
        .arg("-C")
        .arg(dir)
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let root = String::from_utf8_lossy(&output.stdout).trim().replace('\\', "/");
    if root.is_empty() {
        None
    } else {
        Some(root)
    }
}

/// 文件与其所在目录：git 命令统一用「父目录作为 cwd + 文件名作为 pathspec」
fn split_file(path: &str) -> Result<(PathBuf, String), String> {
    let p = Path::new(path);
    let dir = p
        .parent()
        .filter(|d| !d.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .ok_or_else(|| format!("无法识别文件路径：{path}"))?;
    let name = p
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .ok_or_else(|| format!("无法识别文件名：{path}"))?;
    Ok((dir, name))
}

fn decode_blob(bytes: &[u8]) -> Result<GitBlob, String> {
    if bytes.len() as u64 > MAX_DIFF_BYTES {
        return Err("文件超过 5 MB，无法对比".to_string());
    }
    if bytes.iter().take(8192).any(|b| *b == 0) {
        return Ok(GitBlob {
            exists: true,
            content: String::new(),
            encoding: "UTF-8".to_string(),
            binary: true,
        });
    }
    let (text, encoding, _) = fs_service::decode(bytes)?;
    Ok(GitBlob {
        exists: true,
        content: text.replace("\r\n", "\n").replace('\r', "\n"),
        encoding,
        binary: false,
    })
}

/// 读取某个提交（HEAD、短 hash 等）里的文件内容，供对比标签页使用
#[tauri::command]
pub fn git_show(path: String, rev: String) -> Result<GitBlob, String> {
    let (dir, _) = split_file(&path)?;
    let root = repo_root(&dir).ok_or_else(|| "不在 git 仓库中".to_string())?;
    let relative = strip_root(&root, &native_path(Path::new(&path)))
        .ok_or_else(|| "无法计算仓库内相对路径".to_string())?;
    let spec = format!("{rev}:{relative}");

    let output = git_command()
        .arg("-C")
        .arg(&root)
        .arg("show")
        .arg(&spec)
        .output()
        .map_err(|error| format!("执行 git 失败：{error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        // 该版本里没有这个路径（新文件 / 未跟踪 / 当时还没创建）：
        // 按“不存在”返回，让前端把这一侧渲染成空，而不是整次对比失败
        if stderr.contains("exists on disk, but not in") || stderr.contains("does not exist in") {
            return Ok(GitBlob {
                exists: false,
                content: String::new(),
                encoding: "UTF-8".to_string(),
                binary: false,
            });
        }
        return Err(stderr.trim().to_string());
    }
    decode_blob(&output.stdout)
}

/// 单个文件的提交历史（含改名追踪），最新的在前
#[tauri::command]
pub fn git_file_log(path: String, limit: Option<u32>) -> Result<Vec<GitCommit>, String> {
    let (dir, name) = split_file(&path)?;
    let count = limit.unwrap_or(50).clamp(1, 500).to_string();
    let output = git_command()
        .arg("--literal-pathspecs")
        .arg("-C")
        .arg(&dir)
        .args([
            "log",
            "--follow",
            // 精确到秒：提交日期按本机时区显示（format-local），Rust 直接传参无需 shell 引号
            "--date=format-local:%Y-%m-%d %H:%M:%S",
            "-n",
            count.as_str(),
            "--pretty=%H%x1f%h%x1f%ad%x1f%an%x1f%s",
            "--",
            name.as_str(),
        ])
        .output()
        .map_err(|error| format!("执行 git 失败：{error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "读取提交历史失败".to_string()
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter_map(|line| {
            let mut parts = line.splitn(5, '\u{1f}');
            Some(GitCommit {
                hash: parts.next()?.to_string(),
                short: parts.next()?.to_string(),
                date: parts.next()?.to_string(),
                author: parts.next()?.to_string(),
                subject: parts.next().unwrap_or("").to_string(),
            })
        })
        .collect())
}

/// 撤销工作区修改：把文件恢复成暂存区 / HEAD 的内容（等价于 IDEA 的 Rollback）
#[tauri::command]
pub fn git_restore(path: String) -> Result<(), String> {
    let (dir, name) = split_file(&path)?;
    let output = git_command()
        .arg("--literal-pathspecs")
        .arg("-C")
        .arg(&dir)
        .args(["checkout", "--", name.as_str()])
        .output()
        .map_err(|error| format!("执行 git 失败：{error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "撤销修改失败".to_string()
        } else {
            stderr
        });
    }
    Ok(())
}

/// 丢弃本地改动并对齐远端：fetch 当前分支的上游远端后 reset --hard。
/// 未跟踪文件保留；返回仓库根与上游分支名，供前端刷新文件树和已打开标签。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitResetReport {
    pub root: String,
    pub upstream: String,
}

#[tauri::command]
pub fn git_discard_to_upstream(path: String) -> Result<GitResetReport, String> {
    let Some(root) = repo_root(Path::new(&path)) else {
        return Err("当前目录不在 git 仓库中".to_string());
    };

    // 先解析上游（如 origin/main），再只抓取对应远端，多远端时不会抓错
    let upstream_output = git_command()
        .arg("-C")
        .arg(&root)
        .args(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])
        .output()
        .map_err(|error| format!("执行 git 失败：{error}"))?;
    if !upstream_output.status.success() {
        return Err("当前分支没有配置上游分支，无法重置到远端。先推送一次并设置 upstream。".to_string());
    }
    let upstream = String::from_utf8_lossy(&upstream_output.stdout)
        .trim()
        .to_string();
    if upstream.is_empty() {
        return Err("无法解析当前分支的上游分支".to_string());
    }

    let mut fetch = git_command();
    fetch.arg("-C").arg(&root).args(["fetch", "--prune"]);
    if let Some((remote, _)) = upstream.split_once('/') {
        fetch.arg(remote);
    }
    let fetched = fetch
        .output()
        .map_err(|error| format!("执行 git fetch 失败：{error}"))?;
    if !fetched.status.success() {
        let stderr = String::from_utf8_lossy(&fetched.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "git fetch 失败".to_string()
        } else {
            stderr
        });
    }

    let reset = git_command()
        .arg("-C")
        .arg(&root)
        .args(["reset", "--hard", upstream.as_str()])
        .output()
        .map_err(|error| format!("执行 git reset 失败：{error}"))?;
    if !reset.status.success() {
        let stderr = String::from_utf8_lossy(&reset.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "git reset 失败".to_string()
        } else {
            stderr
        });
    }

    Ok(GitResetReport { root, upstream })
}

/// 把文件加入暂存区
#[tauri::command]
pub fn git_add(path: String) -> Result<(), String> {
    let (dir, name) = split_file(&path)?;
    let output = git_command()
        .arg("--literal-pathspecs")
        .arg("-C")
        .arg(&dir)
        .args(["add", "--", name.as_str()])
        .output()
        .map_err(|error| format!("执行 git 失败：{error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "添加到暂存区失败".to_string()
        } else {
            stderr
        });
    }
    Ok(())
}
