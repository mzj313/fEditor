//! 磁盘健康：调用 Windows 自带的存储 API（Get-PhysicalDisk /
//! Get-StorageReliabilityCounter）读取型号、容量、健康度、温度等。
//!
//! 普通权限下可靠性计数器不可用（Access to a CIM resource was not available），
//! 温度 / 磨损 / 通电时间只能通过一次提权读取拿到，所以提供两个命令：
//! - read_disk_health：普通权限，只读基础信息
//! - read_disk_health_elevated：弹一次 UAC，提权进程把完整结果写临时文件后读回

use serde::Serialize;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DiskHealth {
    pub name: String,
    pub size: u64,
    pub bus_type: String,
    pub media_type: String,
    pub health: String,
    pub firmware: String,
    pub serial: String,
    /// 摄氏度；不支持的盘或未提权时为 None
    pub temperature: Option<i64>,
    /// 磨损百分比 0-100；健康度 = 100 - wear
    pub wear: Option<i64>,
    pub power_on_hours: Option<i64>,
}

/// 系统信息概览：一次调用同时返回 CPU/内存与磁盘基础信息，
/// 避免前端串起两次 PowerShell，打开面板少等一次进程启动
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    pub system: SystemInfo,
    pub disks: Vec<DiskHealth>,
}

/// 静态信息（CPU 型号、磁盘型号/容量）几乎不变，缓存后刷新只查使用率与内存。
/// Windows 已改用原生 API（毫秒级），这里只给 macOS 的 system_profiler 用
#[cfg(target_os = "macos")]
struct StaticInfo {
    cpus: Vec<CpuInfo>,
    disks: Vec<DiskHealth>,
}

#[cfg(target_os = "macos")]
static STATIC_CACHE: std::sync::Mutex<Option<(std::time::Instant, StaticInfo)>> =
    std::sync::Mutex::new(None);
#[cfg(target_os = "macos")]
const STATIC_TTL_SECS: u64 = 600;

#[tauri::command]
pub async fn read_overview() -> Result<Overview, String> {
    tauri::async_runtime::spawn_blocking(read_overview_blocking)
        .await
        .map_err(|e| format!("读取系统信息失败：{e}"))?
}

/// 提权读取：会弹一次 UAC，成功后温度 / 磨损 / 通电时间可用
#[tauri::command]
pub async fn read_disk_health_elevated() -> Result<Vec<DiskHealth>, String> {
    tauri::async_runtime::spawn_blocking(read_disk_health_elevated_blocking)
        .await
        .map_err(|e| format!("读取磁盘信息失败：{e}"))?
}

/// 详细采集（提权用）：Get-PhysicalDisk 能带出温度、磨损、通电时间，
/// 但模块加载和可靠性计数器都很慢，只在用户授权后跑一次
#[cfg(target_os = "windows")]
const DETAIL_COLLECT_SCRIPT: &str = r#"
$disks = Get-PhysicalDisk | ForEach-Object {
  $counter = $_ | Get-StorageReliabilityCounter -ErrorAction SilentlyContinue
  [pscustomobject]@{
    name = $_.FriendlyName
    size = $_.Size
    busType = [string]$_.BusType
    mediaType = [string]$_.MediaType
    health = [string]$_.HealthStatus
    firmware = $_.FirmwareVersion
    serial = $_.SerialNumber
    temperature = $counter.Temperature
    wear = $counter.Wear
    powerOnHours = $counter.PowerOnHours
  }
}
"#;

/// 首次调用：静态信息 + 动态信息一次拿全
#[cfg(target_os = "windows")]
const FULL_SCRIPT: &str = r#"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$cpus = Get-CimInstance Win32_Processor | ForEach-Object {
  [pscustomobject]@{
    name = $_.Name.Trim()
    cores = $_.NumberOfCores
    threads = $_.NumberOfLogicalProcessors
    maxClockMhz = $_.MaxClockSpeed
  }
}
$perf = Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'" -ErrorAction SilentlyContinue
$os = Get-CimInstance Win32_OperatingSystem
$disks = Get-CimInstance Win32_DiskDrive | ForEach-Object {
  [pscustomobject]@{
    name = $_.Model
    size = $_.Size
    busType = [string]$_.InterfaceType
    mediaType = [string]$_.MediaType
    health = [string]$_.Status
    firmware = $_.FirmwareRevision
    serial = $_.SerialNumber
  }
}
[pscustomobject]@{
  cpus = @($cpus)
  cpuUsage = if ($perf) { [int]$perf.PercentProcessorTime } else { 0 }
  totalMemory = [long]$os.TotalVisibleMemorySize * 1024
  freeMemory = [long]$os.FreePhysicalMemory * 1024
  disks = @($disks)
} | ConvertTo-Json -Compress -Depth 4
"#;

#[cfg(target_os = "windows")]
fn run_powershell(script: &str) -> Result<serde_json::Value, String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    // 不弹出控制台窗口
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let output = Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("无法调用 PowerShell：{e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("读取系统信息失败：{}", stderr.trim()));
    }

    let text = String::from_utf8_lossy(&output.stdout);
    serde_json::from_str(text.trim_start_matches('\u{feff}').trim())
        .map_err(|e| format!("解析系统信息失败：{e}"))
}

#[cfg(target_os = "windows")]
fn read_overview_blocking() -> Result<Overview, String> {
    // 优先走原生 API：无需启动 PowerShell 进程，首次打开约 0.3 秒
    if let Some(overview) = win_native::overview() {
        return Ok(overview);
    }

    // 原生读取失败（权限受限、特殊硬件）时回到 PowerShell 兜底
    let value = run_powershell(FULL_SCRIPT)?;
    let cpus = parse_cpus(&value);
    let disks = parse_disks_value(&value);
    Ok(Overview {
        system: SystemInfo {
            cpus,
            cpu_usage: json_num(&value, "cpuUsage").unwrap_or(0),
            total_memory: value.get("totalMemory").and_then(|v| v.as_u64()).unwrap_or(0),
            free_memory: value.get("freeMemory").and_then(|v| v.as_u64()).unwrap_or(0),
        },
        disks,
    })
}

/// Windows 原生读取：CPU 使用率、内存、CPU 型号与物理磁盘都通过系统 API 直接取，
/// 只有需要管理员权限的温度 / 磨损 / 通电时间仍走提权 PowerShell。
#[cfg(target_os = "windows")]
mod win_native {
    use std::ffi::c_void;

    use super::{CpuInfo, DiskHealth, Overview, SystemInfo};

    const INVALID_HANDLE: isize = -1;
    /// CTL_CODE(IOCTL_STORAGE_BASE, 0, METHOD_BUFFERED, FILE_ANY_ACCESS)
    const IOCTL_STORAGE_QUERY_PROPERTY: u32 = 0x002D_1400;
    const IOCTL_STORAGE_PREDICT_FAILURE: u32 = 0x002D_1100;
    /// CTL_CODE(IOCTL_DISK_BASE, 0x0028, METHOD_BUFFERED, FILE_ANY_ACCESS)
    const IOCTL_DISK_GET_DRIVE_GEOMETRY_EX: u32 = 0x0007_00A0;
    const STORAGE_DEVICE_PROPERTY: u32 = 0;
    const PROPERTY_STANDARD_QUERY: u32 = 0;
    const RELATION_PROCESSOR_CORE: u32 = 0;
    const ALL_PROCESSOR_GROUPS: u16 = 0xFFFF;

    const HKEY_LOCAL_MACHINE: isize = 0x8000_0002u32 as isize;
    const RRF_RT_REG_SZ: u32 = 0x0000_0002;
    const RRF_RT_REG_DWORD: u32 = 0x0000_0010;

    #[repr(C)]
    struct MemoryStatusEx {
        length: u32,
        memory_load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended_virtual: u64,
    }

    #[repr(C)]
    struct StoragePropertyQuery {
        property_id: u32,
        query_type: u32,
        additional: [u8; 1],
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetSystemTimes(idle: *mut u64, kernel: *mut u64, user: *mut u64) -> i32;
        fn GlobalMemoryStatusEx(buffer: *mut MemoryStatusEx) -> i32;
        fn GetLogicalProcessorInformationEx(
            relationship: u32,
            buffer: *mut c_void,
            returned: *mut u32,
        ) -> i32;
        fn GetActiveProcessorCount(group: u16) -> u32;
        fn CreateFileW(
            file_name: *const u16,
            desired_access: u32,
            share_mode: u32,
            security: *const c_void,
            creation: u32,
            flags: u32,
            template: isize,
        ) -> isize;
        fn DeviceIoControl(
            handle: isize,
            code: u32,
            in_buffer: *const c_void,
            in_size: u32,
            out_buffer: *mut c_void,
            out_size: u32,
            returned: *mut u32,
            overlapped: *mut c_void,
        ) -> i32;
        fn CloseHandle(handle: isize) -> i32;
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn RegGetValueW(
            key: isize,
            sub_key: *const u16,
            value: *const u16,
            flags: u32,
            value_type: *mut u32,
            data: *mut c_void,
            data_size: *mut u32,
        ) -> i32;
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub(super) fn overview() -> Option<Overview> {
        let cpus = vec![CpuInfo {
            name: cpu_name()?,
            cores: core_count(),
            threads: thread_count(),
            max_clock_mhz: cpu_max_mhz().unwrap_or(0),
        }];
        let (total_memory, free_memory) = memory()?;
        let disks = disks();
        if disks.is_empty() {
            // 磁盘是概览的主体，拿不到就退回 PowerShell，避免只显示半张面板
            return None;
        }
        Some(Overview {
            system: SystemInfo {
                cpus,
                cpu_usage: cpu_usage(),
                total_memory,
                free_memory,
            },
            disks,
        })
    }

    fn cpu_name() -> Option<String> {
        let sub_key = wide("HARDWARE\\DESCRIPTION\\System\\CentralProcessor\\0");
        let value = wide("ProcessorNameString");
        let mut buffer = vec![0u16; 256];
        let mut size = (buffer.len() * 2) as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                sub_key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buffer.as_mut_ptr() as *mut c_void,
                &mut size,
            )
        };
        if status != 0 {
            return None;
        }
        let len = buffer.iter().position(|ch| *ch == 0).unwrap_or(0);
        let text = String::from_utf16_lossy(&buffer[..len]).trim().to_string();
        (!text.is_empty()).then_some(text)
    }

    fn cpu_max_mhz() -> Option<i64> {
        let sub_key = wide("HARDWARE\\DESCRIPTION\\System\\CentralProcessor\\0");
        let value = wide("~MHz");
        let mut data = 0u32;
        let mut size = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_LOCAL_MACHINE,
                sub_key.as_ptr(),
                value.as_ptr(),
                RRF_RT_REG_DWORD,
                std::ptr::null_mut(),
                (&mut data as *mut u32).cast(),
                &mut size,
            )
        };
        (status == 0 && data > 0).then_some(data as i64)
    }

    /// 物理核心数：统计 RelationProcessorCore 记录条数
    fn core_count() -> i64 {
        let mut needed = 0u32;
        unsafe {
            if GetLogicalProcessorInformationEx(
                RELATION_PROCESSOR_CORE,
                std::ptr::null_mut(),
                &mut needed,
            ) != 0
                || needed == 0
            {
                return 0;
            }
            let mut buffer = vec![0u8; needed as usize];
            if GetLogicalProcessorInformationEx(
                RELATION_PROCESSOR_CORE,
                buffer.as_mut_ptr().cast(),
                &mut needed,
            ) == 0
            {
                return 0;
            }
            let mut offset = 0usize;
            let mut count = 0i64;
            while offset + 8 <= needed as usize {
                let relationship =
                    u32::from_ne_bytes(buffer[offset..offset + 4].try_into().unwrap_or([0; 4]));
                let size = u32::from_ne_bytes(
                    buffer[offset + 4..offset + 8].try_into().unwrap_or([0; 4]),
                ) as usize;
                if size < 8 || offset + size > needed as usize {
                    break;
                }
                if relationship == RELATION_PROCESSOR_CORE {
                    count += 1;
                }
                offset += size;
            }
            count
        }
    }

    fn thread_count() -> i64 {
        let count = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) };
        count as i64
    }

    fn system_times() -> Option<(u64, u64, u64)> {
        let (mut idle, mut kernel, mut user) = (0u64, 0u64, 0u64);
        let ok = unsafe { GetSystemTimes(&mut idle, &mut kernel, &mut user) };
        (ok != 0).then_some((idle, kernel, user))
    }

    /// 两次采样求差值：kernel 时间包含 idle，需要先扣掉
    fn cpu_usage() -> i64 {
        let Some(first) = system_times() else {
            return 0;
        };
        std::thread::sleep(std::time::Duration::from_millis(200));
        let Some(second) = system_times() else {
            return 0;
        };
        let idle = second.0.saturating_sub(first.0);
        let total = second.1.saturating_sub(first.1) + second.2.saturating_sub(first.2);
        if total == 0 {
            return 0;
        }
        let busy = total.saturating_sub(idle);
        ((busy as f64 / total as f64) * 100.0).round() as i64
    }

    fn memory() -> Option<(u64, u64)> {
        let mut status = MemoryStatusEx {
            length: std::mem::size_of::<MemoryStatusEx>() as u32,
            memory_load: 0,
            total_phys: 0,
            avail_phys: 0,
            total_page_file: 0,
            avail_page_file: 0,
            total_virtual: 0,
            avail_virtual: 0,
            avail_extended_virtual: 0,
        };
        let ok = unsafe { GlobalMemoryStatusEx(&mut status) };
        (ok != 0).then_some((status.total_phys, status.avail_phys))
    }

    fn read_u32(bytes: &[u8], offset: usize) -> u32 {
        bytes
            .get(offset..offset + 4)
            .and_then(|slice| slice.try_into().ok())
            .map(u32::from_ne_bytes)
            .unwrap_or(0)
    }

    /// 设备描述符里的字符串按偏移存放，0 表示没有
    fn read_text(bytes: &[u8], offset: u32) -> String {
        let offset = offset as usize;
        if offset == 0 || offset >= bytes.len() {
            return String::new();
        }
        let end = bytes[offset..]
            .iter()
            .position(|byte| *byte == 0)
            .map(|len| offset + len)
            .unwrap_or(bytes.len());
        String::from_utf8_lossy(&bytes[offset..end]).trim().to_string()
    }

    fn bus_name(code: u32) -> String {
        match code {
            1 => "SCSI",
            2 => "ATAPI",
            3 => "ATA",
            4 => "1394",
            5 => "SSA",
            6 => "Fibre",
            7 => "USB",
            8 => "RAID",
            9 => "iSCSI",
            10 => "SAS",
            11 => "SATA",
            12 => "SD",
            13 => "MMC",
            14 => "Virtual",
            15 => "FileBackedVirtual",
            16 => "Storage Spaces",
            17 => "NVMe",
            18 => "SCM",
            19 => "UFS",
            _ => "Unknown",
        }
        .to_string()
    }

    /// 物理磁盘型号/固件/序列号/总线类型；无管理员权限也能读
    fn disk_descriptor(handle: isize) -> Option<Vec<u8>> {
        let query = StoragePropertyQuery {
            property_id: STORAGE_DEVICE_PROPERTY,
            query_type: PROPERTY_STANDARD_QUERY,
            additional: [0],
        };
        let mut buffer = vec![0u8; 1024];
        let mut returned = 0u32;
        let ok = unsafe {
            DeviceIoControl(
                handle,
                IOCTL_STORAGE_QUERY_PROPERTY,
                (&query as *const StoragePropertyQuery).cast(),
                std::mem::size_of::<StoragePropertyQuery>() as u32,
                buffer.as_mut_ptr().cast(),
                buffer.len() as u32,
                &mut returned,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || returned < 36 {
            return None;
        }
        buffer.truncate(returned as usize);
        Some(buffer)
    }

    fn disk_length(handle: isize) -> u64 {
        // GET_LENGTH_INFO 会被拒绝（需要 GENERIC_READ），几何信息接口无此限制：
        // DISK_GEOMETRY_EX 前 24 字节是 DISK_GEOMETRY，紧随其后的 DiskSize 在偏移 24
        let mut geometry = [0u8; 256];
        let mut returned = 0u32;
        let ok = unsafe {
            DeviceIoControl(
                handle,
                IOCTL_DISK_GET_DRIVE_GEOMETRY_EX,
                std::ptr::null(),
                0,
                geometry.as_mut_ptr().cast(),
                geometry.len() as u32,
                &mut returned,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 || returned < 32 {
            return 0;
        }
        let length = i64::from_ne_bytes(geometry[24..32].try_into().unwrap_or_default());
        if length <= 0 { 0 } else { length as u64 }
    }

    /// 预测性故障检测：大多数机器无需管理员即可读取；
    /// 输出是 DWORD + 512 字节厂商数据，缓冲小了会报 ERROR_INSUFFICIENT_BUFFER
    fn disk_health(handle: isize) -> String {
        let mut result = [0u8; 1024];
        let mut returned = 0u32;
        let ok = unsafe {
            DeviceIoControl(
                handle,
                IOCTL_STORAGE_PREDICT_FAILURE,
                std::ptr::null(),
                0,
                result.as_mut_ptr().cast(),
                result.len() as u32,
                &mut returned,
                std::ptr::null_mut(),
            )
        };
        if ok == 0 {
            return "—".to_string();
        }
        if read_u32(&result, 0) != 0 {
            "Pred Fail".to_string()
        } else {
            "OK".to_string()
        }
    }

    fn disks() -> Vec<DiskHealth> {
        let mut disks = Vec::new();
        for index in 0..16u32 {
            let path = wide(&format!("\\\\.\\PhysicalDrive{index}"));
            // 访问权限 0 即可查询属性；共享读写避免独占冲突
            let handle = unsafe {
                CreateFileW(path.as_ptr(), 0, 3, std::ptr::null(), 3, 0, 0)
            };
            if handle == INVALID_HANDLE {
                continue;
            }
            if let Some(descriptor) = disk_descriptor(handle) {
                let product = read_text(&descriptor, read_u32(&descriptor, 16));
                let vendor = read_text(&descriptor, read_u32(&descriptor, 12));
                let name = if !product.is_empty() {
                    if vendor.is_empty() {
                        product
                    } else {
                        format!("{vendor} {product}")
                    }
                } else if !vendor.is_empty() {
                    vendor
                } else {
                    format!("PhysicalDrive{index}")
                };
                disks.push(DiskHealth {
                    name,
                    size: disk_length(handle),
                    bus_type: bus_name(read_u32(&descriptor, 28)),
                    media_type: String::new(),
                    health: disk_health(handle),
                    firmware: read_text(&descriptor, read_u32(&descriptor, 20)),
                    serial: read_text(&descriptor, read_u32(&descriptor, 24)),
                    temperature: None,
                    wear: None,
                    power_on_hours: None,
                });
            }
            unsafe {
                CloseHandle(handle);
            }
        }
        disks
    }
}

#[cfg(target_os = "windows")]
fn read_disk_health_elevated_blocking() -> Result<Vec<DiskHealth>, String> {
    use std::ffi::c_void;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    // 直接调 ShellExecuteW 发起 runas；比嵌套 PowerShell 更可靠，
    // 且返回值能明确区分「用户取消 UAC」和「启动失败」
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

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let temp = std::env::temp_dir();
    let out_path = temp.join(format!("feditor-disk-{stamp}.json"));
    let script_path = temp.join(format!("feditor-disk-{stamp}.ps1"));

    // 提权脚本：把 JSON 写到临时文件（runas 拿不到子进程 stdout）
    let script = format!(
        "$ErrorActionPreference = 'Stop'\r\n{DETAIL_COLLECT_SCRIPT}\r\n$json = ConvertTo-Json -InputObject @($disks) -Compress\r\n[IO.File]::WriteAllText('{out}', $json, (New-Object System.Text.UTF8Encoding($false)))",
        out = out_path.to_string_lossy().replace('\'', "''")
    );
    std::fs::write(&script_path, script).map_err(|e| format!("无法写入临时脚本：{e}"))?;

    let operation = wide("runas");
    let file = wide("powershell.exe");
    let parameters = wide(&format!(
        "-NoProfile -ExecutionPolicy Bypass -File \"{}\"",
        script_path.display()
    ));
    // SW_HIDE = 0：提权 PowerShell 不显示黑窗，UAC 确认框由系统弹出
    let launched = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            operation.as_ptr(),
            file.as_ptr(),
            parameters.as_ptr(),
            std::ptr::null(),
            0,
        )
    };

    // ShellExecuteW 返回值 <= 32 表示失败，用户取消 UAC 时通常是 5 / 1223
    if launched as isize <= 32 {
        let _ = std::fs::remove_file(&script_path);
        return Err("已取消管理员授权".to_string());
    }

    // 提权进程在后台异步执行，轮询等待结果文件
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if out_path.exists() {
            let text =
                std::fs::read_to_string(&out_path).map_err(|e| format!("读取结果失败：{e}"))?;
            let _ = std::fs::remove_file(&out_path);
            let _ = std::fs::remove_file(&script_path);
            // PowerShell 5.1 的 UTF8 可能带 BOM，解析前去掉
            return parse_disks(text.trim_start_matches('\u{feff}').trim());
        }
        if Instant::now() > deadline {
            let _ = std::fs::remove_file(&script_path);
            return Err("提权读取超时".to_string());
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

/// JSON 对象转磁盘结构；单块盘与数组共用同一套字段映射
#[cfg(target_os = "windows")]
fn disk_from_value(item: &serde_json::Value) -> DiskHealth {
    DiskHealth {
        name: json_str(item, "name"),
        size: item.get("size").and_then(|v| v.as_u64()).unwrap_or(0),
        bus_type: json_str(item, "busType"),
        media_type: json_str(item, "mediaType"),
        health: json_str(item, "health"),
        firmware: json_str(item, "firmware"),
        serial: json_str(item, "serial"),
        temperature: json_num(item, "temperature"),
        wear: json_num(item, "wear"),
        power_on_hours: json_num(item, "powerOnHours"),
    }
}

#[cfg(target_os = "windows")]
fn parse_disks(text: &str) -> Result<Vec<DiskHealth>, String> {
    if text.is_empty() {
        return Ok(Vec::new());
    }
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("解析磁盘信息失败：{e}"))?;
    // 单块磁盘时 ConvertTo-Json 可能给对象而不是数组，这里统一成数组
    Ok(match value {
        serde_json::Value::Array(items) => items.iter().map(disk_from_value).collect(),
        other => vec![disk_from_value(&other)],
    })
}

/// 从概览结果里取磁盘数组，同样兼容单块盘被序列化成对象的情况
#[cfg(target_os = "windows")]
fn parse_disks_value(value: &serde_json::Value) -> Vec<DiskHealth> {
    match value.get("disks") {
        Some(serde_json::Value::Array(items)) => items.iter().map(disk_from_value).collect(),
        Some(other) => vec![disk_from_value(other)],
        None => Vec::new(),
    }
}

#[cfg(target_os = "windows")]
fn parse_cpus(value: &serde_json::Value) -> Vec<CpuInfo> {
    value
        .get("cpus")
        .and_then(|v| v.as_array())
        .map(|items| {
            items
                .iter()
                .map(|item| CpuInfo {
                    name: json_str(item, "name"),
                    cores: json_num(item, "cores").unwrap_or(0),
                    threads: json_num(item, "threads").unwrap_or(0),
                    max_clock_mhz: json_num(item, "maxClockMhz").unwrap_or(0),
                })
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
fn json_str(value: &serde_json::Value, key: &str) -> String {
    value
        .get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

#[cfg(target_os = "windows")]
fn json_num(value: &serde_json::Value, key: &str) -> Option<i64> {
    value.get(key).and_then(|v| v.as_i64())
}

/* ---------------- macOS ---------------- */

#[cfg(target_os = "macos")]
fn run_mac_command(program: &str, args: &[&str]) -> Result<String, String> {
    let output = std::process::Command::new(program)
        .args(args)
        .env("LC_ALL", "C")
        .output()
        .map_err(|e| format!("执行 {program} 失败：{e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("{program} 执行失败：{}", stderr.trim()));
    }
    String::from_utf8(output.stdout).map_err(|e| format!("{program} 输出无法解析：{e}"))
}

#[cfg(target_os = "macos")]
fn mac_sysctl(key: &str) -> Option<String> {
    run_mac_command("/usr/sbin/sysctl", &["-n", key])
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

#[cfg(target_os = "macos")]
fn mac_sysctl_u64(key: &str) -> Option<u64> {
    mac_sysctl(key).and_then(|value| value.parse().ok())
}

/// 内存可用量：free + inactive + speculative 页数，乘以页大小
#[cfg(target_os = "macos")]
fn read_mac_free_memory(total: u64) -> Result<u64, String> {
    let output = run_mac_command("/usr/bin/vm_stat", &[])?;
    let mut page_size = 4096u64;
    if let Some(first) = output.lines().next() {
        if let Some(index) = first.find("page size of ") {
            let rest = &first[index + "page size of ".len()..];
            page_size = rest
                .split_whitespace()
                .next()
                .and_then(|value| value.parse().ok())
                .unwrap_or(4096);
        }
    }

    let mut pages = 0u64;
    for line in output.lines() {
        let Some((label, value)) = line.split_once(':') else {
            continue;
        };
        if !matches!(
            label.trim(),
            "Pages free" | "Pages inactive" | "Pages speculative"
        ) {
            continue;
        }
        if let Some(count) = value
            .trim()
            .trim_end_matches('.')
            .split_whitespace()
            .next()
            .and_then(|value| value.parse::<u64>().ok())
        {
            pages = pages.saturating_add(count);
        }
    }
    Ok(pages.saturating_mul(page_size).min(total))
}

/// 从 top 的汇总行取闲置百分比，反推总使用率
#[cfg(target_os = "macos")]
fn read_mac_cpu_usage() -> Result<i64, String> {
    let output = run_mac_command("/usr/bin/top", &["-l", "1", "-n", "0"])?;
    for line in output.lines() {
        let Some(rest) = line.trim_start().strip_prefix("CPU usage:") else {
            continue;
        };
        let tokens: Vec<&str> = rest.split_whitespace().collect();
        for (index, token) in tokens.iter().enumerate() {
            if *token != "idle" || index == 0 {
                continue;
            }
            if let Ok(idle) = tokens[index - 1].trim_end_matches('%').parse::<f64>() {
                return Ok((100.0 - idle).round().clamp(0.0, 100.0) as i64);
            }
        }
    }
    Err("解析 CPU 使用率失败".to_string())
}

/// system_profiler 的数据类型有时返回数组、有时返回带 `_items` 的对象，
/// 这里统一摊平成条目列表
#[cfg(target_os = "macos")]
fn sp_items<'a>(value: &'a serde_json::Value) -> Vec<&'a serde_json::Value> {
    if let Some(array) = value.as_array() {
        let mut items = Vec::new();
        for item in array {
            match item.get("_items").and_then(|value| value.as_array()) {
                Some(inner) => items.extend(inner.iter()),
                None => items.push(item),
            }
        }
        items
    } else {
        value
            .get("_items")
            .and_then(|value| value.as_array())
            .map(|array| array.iter().collect())
            .unwrap_or_default()
    }
}

/// 日志式读取物理磁盘：NVMe 报告型号/固件/序列号，存储卷补外置盘
#[cfg(target_os = "macos")]
fn read_mac_disks() -> Result<Vec<DiskHealth>, String> {
    let output = run_mac_command(
        "/usr/sbin/system_profiler",
        &["-json", "SPNVMeDataType", "SPStorageDataType"],
    )?;
    let root: serde_json::Value = serde_json::from_str(&output)
        .map_err(|e| format!("解析磁盘信息失败：{e}"))?;

    let mut disks = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for item in root.get("SPNVMeDataType").map(sp_items).unwrap_or_default() {
        let model = json_str(item, "device_model");
        let name = if model.is_empty() {
            json_str(item, "_name")
        } else {
            model
        };
        if name.is_empty() || !seen.insert(name.clone()) {
            continue;
        }
        disks.push(DiskHealth {
            name,
            size: item
                .get("size_in_bytes")
                .and_then(|value| value.as_u64())
                .unwrap_or(0),
            bus_type: "NVMe".to_string(),
            media_type: "SSD".to_string(),
            health: json_str(item, "smart_status"),
            firmware: json_str(item, "device_revision"),
            serial: json_str(item, "device_serial"),
            temperature: None,
            wear: None,
            power_on_hours: None,
        });
    }

    for item in root.get("SPStorageDataType").map(sp_items).unwrap_or_default() {
        let Some(drive) = item.get("physical_drive") else {
            continue;
        };
        let device = json_str(drive, "device_name");
        let protocol = json_str(drive, "protocol");
        if device.is_empty() || protocol == "Disk Image" || !seen.insert(device.clone()) {
            continue;
        }
        let media = json_str(drive, "medium_type");
        disks.push(DiskHealth {
            name: if device.is_empty() {
                json_str(item, "_name")
            } else {
                device
            },
            size: item
                .get("size_in_bytes")
                .and_then(|value| value.as_u64())
                .unwrap_or(0),
            bus_type: protocol,
            media_type: match media.as_str() {
                "ssd" => "SSD".to_string(),
                "rotational" => "HDD".to_string(),
                other => other.to_string(),
            },
            health: json_str(drive, "smart_status"),
            firmware: String::new(),
            serial: String::new(),
            temperature: None,
            wear: None,
            power_on_hours: None,
        });
    }

    Ok(disks)
}

#[cfg(target_os = "macos")]
fn read_overview_blocking() -> Result<Overview, String> {
    let total_memory = mac_sysctl_u64("hw.memsize").ok_or("读取内存总量失败")?;
    let cached = STATIC_CACHE.lock().ok().and_then(|guard| {
        guard.as_ref().and_then(|(at, info)| {
            (at.elapsed().as_secs() < STATIC_TTL_SECS).then(|| StaticInfo {
                cpus: info.cpus.clone(),
                disks: info.disks.clone(),
            })
        })
    });

    let (cpus, disks) = match cached {
        Some(info) => (info.cpus, info.disks),
        None => {
            let cpus = vec![CpuInfo {
                name: mac_sysctl("machdep.cpu.brand_string").unwrap_or_else(|| "Apple Silicon".to_string()),
                cores: mac_sysctl("hw.physicalcpu")
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(0),
                threads: mac_sysctl("hw.logicalcpu")
                    .and_then(|value| value.parse().ok())
                    .unwrap_or(0),
                max_clock_mhz: mac_sysctl("hw.cpufrequency_max")
                    .and_then(|value| value.parse::<i64>().ok())
                    .map(|hz| hz / 1_000_000)
                    .unwrap_or(0),
            }];
            let disks = read_mac_disks()?;
            if let Ok(mut guard) = STATIC_CACHE.lock() {
                *guard = Some((
                    std::time::Instant::now(),
                    StaticInfo {
                        cpus: cpus.clone(),
                        disks: disks.clone(),
                    },
                ));
            }
            (cpus, disks)
        }
    };

    Ok(Overview {
        system: SystemInfo {
            cpus,
            cpu_usage: read_mac_cpu_usage()?,
            total_memory,
            free_memory: read_mac_free_memory(total_memory)?,
        },
        disks,
    })
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn read_overview_blocking() -> Result<Overview, String> {
    Err("当前系统暂不支持系统信息读取（仅 Windows / macOS）".to_string())
}

#[cfg(target_os = "macos")]
fn read_disk_health_elevated_blocking() -> Result<Vec<DiskHealth>, String> {
    Err("macOS 暂不支持读取磁盘温度与磨损数据".to_string())
}

#[cfg(not(any(target_os = "windows", target_os = "macos")))]
fn read_disk_health_elevated_blocking() -> Result<Vec<DiskHealth>, String> {
    Err("当前系统暂不支持磁盘健康读取（仅 Windows / macOS）".to_string())
}

/* ---------------- CPU / 内存 ---------------- */

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CpuInfo {
    pub name: String,
    pub cores: i64,
    pub threads: i64,
    pub max_clock_mhz: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemInfo {
    pub cpus: Vec<CpuInfo>,
    /// 总 CPU 使用率 0-100，来自性能计数器的采样窗口平均值
    pub cpu_usage: i64,
    pub total_memory: u64,
    pub free_memory: u64,
}
