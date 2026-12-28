use std::{
    collections::{HashMap, HashSet, VecDeque},
    io::{BufRead, BufReader},
    net::TcpListener,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::{
    error::{WalError, WalResult},
    info,
};

#[cfg(target_os = "macos")]
mod macos;

const MAX_LOG_LINES: usize = 200;
/// WAL 管理任何本地服务时都携带的请求头，值与注入给服务的 `WAL_SERVICE_TOKEN` 相同。
const SERVICE_TOKEN_HEADER: &str = "X-WAL-Service-Token";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceRuntimeConfig {
    pub port: u16,
    pub token: String,
    pub data_dir: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartServiceRequest {
    pub mod_id: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    pub cwd: Option<String>,
    #[serde(default)]
    pub env: HashMap<String, String>,
    pub port: Option<u16>,
    pub source_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatusDto {
    pub mod_id: String,
    pub running: bool,
    pub pid: Option<u32>,
    pub port: u16,
    pub data_dir: String,
    pub started_at: Option<u64>,
    pub last_error: Option<String>,
    pub logs: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ServiceLogEvent {
    mod_id: String,
    stream: String,
    line: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHttpResponse {
    pub status: u16,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PortOccupant {
    pub pid: u32,
    pub process_name: Option<String>,
    pub command_line: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PortStatusDto {
    pub port: u16,
    pub in_use: bool,
    pub occupants: Vec<PortOccupant>,
}

struct ManagedService {
    mod_id: String,
    pid: Option<u32>,
    port: u16,
    data_dir: String,
    running: bool,
    started_at: Option<u64>,
    last_error: Option<String>,
    child: Arc<Mutex<Option<Child>>>,
    logs: Arc<Mutex<VecDeque<String>>>,
}

static SERVICES: LazyLock<Mutex<HashMap<String, ManagedService>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
// A dependency probe or graceful shutdown can outlive another UI request.
// Serialize lifecycle changes without blocking status/log readers.
static LIFECYCLE: Mutex<()> = Mutex::new(());

fn sanitize_id(id: &str) -> String {
    let cleaned: String = id
        .chars()
        .filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .filter(|c| !c.is_control())
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        "service".to_string()
    } else {
        trimmed.to_string()
    }
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn generate_secret_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

fn service_configs_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("service-configs")
}

fn service_data_dir(app_data_dir: &Path, mod_id: &str) -> PathBuf {
    app_data_dir.join("service-data").join(sanitize_id(mod_id))
}

fn config_file_path(app_data_dir: &Path, mod_id: &str) -> PathBuf {
    service_configs_dir(app_data_dir).join(format!("{}.json", sanitize_id(mod_id)))
}

/// Mod 没有声明端口时由系统分配一个空闲端口。写进运行配置后一直沿用，两端拿到的是同一个。
fn allocate_port() -> WalResult<u16> {
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|listener| listener.local_addr())
        .map(|addr| addr.port())
        .map_err(|_| WalError::IoError)
}

/// 读取或初始化某个 Mod 的本地服务运行配置（端口、写入/管理令牌、数据目录）。
pub fn get_or_init_config(
    app_data_dir: &Path,
    mod_id: &str,
    default_port: Option<u16>,
) -> WalResult<ServiceRuntimeConfig> {
    let cfg_dir = service_configs_dir(app_data_dir);
    let data_dir = service_data_dir(app_data_dir, mod_id);
    std::fs::create_dir_all(&cfg_dir).map_err(|_| WalError::IoError)?;
    std::fs::create_dir_all(&data_dir).map_err(|_| WalError::IoError)?;

    let cfg_path = config_file_path(app_data_dir, mod_id);
    if cfg_path.exists() {
        if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
            if let Ok(mut parsed) = serde_json::from_str::<ServiceRuntimeConfig>(&raw) {
                parsed.data_dir = data_dir.to_string_lossy().to_string();
                let mut changed = false;
                if let Some(p) = default_port {
                    if p > 0 && parsed.port != p {
                        parsed.port = p;
                        changed = true;
                    }
                }
                if !parsed.token.is_empty() {
                    if changed {
                        if let Ok(json) = serde_json::to_string_pretty(&parsed) {
                            let _ = std::fs::write(&cfg_path, json);
                        }
                    }
                    return Ok(parsed);
                }
            }
        }
    }

    let cfg = ServiceRuntimeConfig {
        port: match default_port {
            Some(port) if port > 0 => port,
            _ => allocate_port()?,
        },
        token: generate_secret_token(),
        data_dir: data_dir.to_string_lossy().to_string(),
    };
    let json = serde_json::to_string_pretty(&cfg).map_err(|_| WalError::IoError)?;
    std::fs::write(&cfg_path, json).map_err(|_| WalError::IoError)?;
    Ok(cfg)
}

fn expand_placeholders(
    input: &str,
    mod_id: &str,
    port: u16,
    token: &str,
    data_dir: &str,
    mod_dir: &str,
) -> String {
    input
        .replace("${port}", &port.to_string())
        .replace("${token}", token)
        .replace("${dataDir}", data_dir)
        .replace("${modDir}", mod_dir)
        .replace("${modId}", mod_id)
}

fn push_log(logs: &Arc<Mutex<VecDeque<String>>>, line: String) {
    if let Ok(mut guard) = logs.lock() {
        if guard.len() >= MAX_LOG_LINES {
            guard.pop_front();
        }
        guard.push_back(line);
    }
}

fn terminate_pid_tree(pid: u32) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

#[cfg(not(target_os = "windows"))]
fn force_kill_pid(pid: u32) {
    let _ = Command::new("/bin/kill")
        .args(["-KILL", &pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn is_port_available(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

#[cfg(any(test, target_os = "windows"))]
fn parse_netstat_listening_pids(output: &str, target_port: u16) -> Vec<u32> {
    let mut pids = Vec::new();
    let mut seen = HashSet::new();
    for line in output.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 5 {
            continue;
        }
        let proto = cols[0];
        if !proto.eq_ignore_ascii_case("TCP") {
            continue;
        }
        let local_addr = cols[1];
        let state = cols[3];
        if !state.eq_ignore_ascii_case("LISTENING") {
            continue;
        }
        let port_str = local_addr.rsplit(':').next().unwrap_or("");
        if port_str.parse::<u16>().ok() != Some(target_port) {
            continue;
        }
        if let Ok(pid) = cols[4].parse::<u32>() {
            if pid > 0 && seen.insert(pid) {
                pids.push(pid);
            }
        }
    }
    pids
}

#[cfg(any(test, not(target_os = "windows")))]
fn parse_lsof_pids(output: &str) -> Vec<u32> {
    let mut pids = Vec::new();
    let mut seen = HashSet::new();
    for line in output.lines() {
        if let Some(rest) = line.strip_prefix('p') {
            if let Ok(pid) = rest.trim().parse::<u32>() {
                if pid > 0 && seen.insert(pid) {
                    pids.push(pid);
                }
            }
        }
    }
    pids
}

fn find_listening_pids(port: u16) -> Vec<u32> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        let mut all = Vec::new();
        let mut seen = HashSet::new();
        for proto in ["TCP", "TCPv6"] {
            if let Ok(out) = Command::new("netstat")
                .args(["-ano", "-p", proto])
                .creation_flags(CREATE_NO_WINDOW)
                .output()
            {
                let text = String::from_utf8_lossy(&out.stdout);
                for pid in parse_netstat_listening_pids(&text, port) {
                    if seen.insert(pid) {
                        all.push(pid);
                    }
                }
            }
        }
        all
    }
    #[cfg(not(target_os = "windows"))]
    {
        let lsof = if cfg!(target_os = "macos") {
            "/usr/sbin/lsof"
        } else {
            "lsof"
        };
        if let Ok(out) = Command::new(lsof)
            .args(["-nP", &format!("-iTCP:{}", port), "-sTCP:LISTEN", "-Fp"])
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            return parse_lsof_pids(&text);
        }
        Vec::new()
    }
}

fn is_protected_pid(pid: u32) -> bool {
    if pid == 0 || pid == std::process::id() {
        return true;
    }
    #[cfg(target_os = "windows")]
    {
        if pid == 4 {
            return true;
        }
    }
    false
}

#[cfg(target_os = "windows")]
fn describe_processes(pids: &[u32]) -> HashMap<u32, (Option<String>, Option<String>)> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let mut result = HashMap::new();
    if pids.is_empty() {
        return result;
    }

    let filter = pids
        .iter()
        .map(|p| format!("ProcessId={}", p))
        .collect::<Vec<_>>()
        .join(" OR ");
    let ps_cmd = format!(
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); \
         $items = @(Get-CimInstance Win32_Process -Filter '{}' | Select-Object ProcessId, Name, CommandLine); \
         $items | ConvertTo-Json -Compress",
        filter
    );

    if let Ok(out) = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &ps_cmd])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
    {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !text.is_empty() {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&text) {
                    let entries: Vec<&serde_json::Value> = match &val {
                        serde_json::Value::Array(arr) => arr.iter().collect(),
                        serde_json::Value::Object(_) => vec![&val],
                        _ => Vec::new(),
                    };
                    for item in entries {
                        if let Some(pid) = item.get("ProcessId").and_then(|v| v.as_u64()) {
                            let name = item
                                .get("Name")
                                .and_then(|v| v.as_str())
                                .map(|s| s.trim().to_string())
                                .filter(|s| !s.is_empty());
                            let cmdline = item
                                .get("CommandLine")
                                .and_then(|v| v.as_str())
                                .map(|s| s.trim().to_string())
                                .filter(|s| !s.is_empty());
                            result.insert(pid as u32, (name, cmdline));
                        }
                    }
                }
            }
        }
    }

    // 兜底：若 PowerShell 未取到进程名，用 tasklist 补齐
    for &pid in pids {
        if result.contains_key(&pid) {
            continue;
        }
        if let Ok(out) = Command::new("tasklist")
            .args(["/FI", &format!("PID eq {}", pid), "/FO", "CSV", "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            if let Some(first_line) = text.lines().next() {
                let first_col = first_line
                    .split(',')
                    .next()
                    .unwrap_or("")
                    .trim_matches('"')
                    .trim();
                if !first_col.is_empty()
                    && !first_col.starts_with("INFO:")
                    && !first_col.starts_with("信息:")
                {
                    result.insert(pid, (Some(first_col.to_string()), None));
                }
            }
        }
    }

    result
}

#[cfg(not(target_os = "windows"))]
fn describe_processes(pids: &[u32]) -> HashMap<u32, (Option<String>, Option<String>)> {
    let mut result = HashMap::new();
    for &pid in pids {
        let name = Command::new("/bin/ps")
            .args(["-p", &pid.to_string(), "-o", "comm="])
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|s| !s.is_empty());
        let cmdline = Command::new("/bin/ps")
            .args(["-p", &pid.to_string(), "-o", "args="])
            .output()
            .ok()
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
            .filter(|s| !s.is_empty());
        if name.is_some() || cmdline.is_some() {
            result.insert(pid, (name, cmdline));
        }
    }
    result
}

/// 检查指定 Mod 服务所需端口是否被外部/残留进程占用。
/// 若端口仅被当前 WAL 正在托管的同一 Mod 进程占用，则视为无需提示冲突。
pub fn check_service_port(
    app_data_dir: &Path,
    mod_id: &str,
    default_port: Option<u16>,
) -> WalResult<PortStatusDto> {
    let cfg = get_or_init_config(app_data_dir, mod_id, default_port)?;
    let port = cfg.port;
    if is_port_available(port) {
        return Ok(PortStatusDto {
            port,
            in_use: false,
            occupants: Vec::new(),
        });
    }

    let managed_pid = SERVICES.lock().ok().and_then(|map| {
        map.get(mod_id)
            .and_then(|s| if s.running { s.pid } else { None })
    });

    let raw_pids = find_listening_pids(port);
    let external_pids: Vec<u32> = raw_pids
        .iter()
        .copied()
        .filter(|pid| !is_protected_pid(*pid) && Some(*pid) != managed_pid)
        .collect();

    // 若唯一监听者是 WAL 自己正在托管的该 Mod 进程，重启时会自动停掉它，不算外部占用冲突
    if !raw_pids.is_empty() && external_pids.is_empty() && managed_pid.is_some() {
        return Ok(PortStatusDto {
            port,
            in_use: false,
            occupants: Vec::new(),
        });
    }

    let details = describe_processes(&external_pids);
    let occupants = external_pids
        .into_iter()
        .map(|pid| {
            let (process_name, command_line) = details.get(&pid).cloned().unwrap_or((None, None));
            PortOccupant {
                pid,
                process_name,
                command_line,
            }
        })
        .collect();

    Ok(PortStatusDto {
        port,
        in_use: true,
        occupants,
    })
}

/// 经用户确认后，结束占用指定本地端口的进程并等待端口释放。
pub fn release_port_occupants(port: u16, requested_pids: Vec<u32>) -> WalResult<Vec<u32>> {
    if is_port_available(port) {
        return Ok(Vec::new());
    }

    let live_pids: HashSet<u32> = find_listening_pids(port).into_iter().collect();
    let targets: Vec<u32> = if requested_pids.is_empty() {
        live_pids
            .iter()
            .copied()
            .filter(|pid| !is_protected_pid(*pid))
            .collect()
    } else {
        requested_pids
            .into_iter()
            .filter(|pid| !is_protected_pid(*pid) && live_pids.contains(pid))
            .collect()
    };

    if targets.is_empty() {
        return Err(WalError::Message(format!(
            "端口 {} 仍被占用，但未识别到可结束的进程（可能需要管理员权限）",
            port
        )));
    }

    for &pid in &targets {
        terminate_pid_tree(pid);
    }

    for attempt in 0..20 {
        if is_port_available(port) {
            info!(
                "已腾退端口 {} (结束进程 PID: {})",
                port,
                targets
                    .iter()
                    .map(|p| p.to_string())
                    .collect::<Vec<_>>()
                    .join(", ")
            );
            return Ok(targets);
        }
        #[cfg(not(target_os = "windows"))]
        if attempt == 6 {
            for &pid in &targets {
                force_kill_pid(pid);
            }
        }
        let _ = attempt;
        std::thread::sleep(Duration::from_millis(150));
    }

    Err(WalError::Message(format!(
        "端口 {} 仍被占用，未能成功释放（占用进程可能需要更高权限或已自动重启）",
        port
    )))
}

fn snapshot_service(s: &ManagedService) -> ServiceStatusDto {
    let logs = s
        .logs
        .lock()
        .map(|q| q.iter().cloned().collect())
        .unwrap_or_default();
    ServiceStatusDto {
        mod_id: s.mod_id.clone(),
        running: s.running,
        pid: s.pid,
        port: s.port,
        data_dir: s.data_dir.clone(),
        started_at: s.started_at,
        last_error: s.last_error.clone(),
        logs,
    }
}

pub fn has_running_services() -> bool {
    SERVICES
        .lock()
        .map(|map| map.values().any(|s| s.running))
        .unwrap_or(false)
}

pub fn list_services() -> Vec<ServiceStatusDto> {
    SERVICES
        .lock()
        .map(|map| map.values().map(snapshot_service).collect())
        .unwrap_or_default()
}

pub fn stop_service(app: Option<&AppHandle>, mod_id: &str) -> WalResult<()> {
    let _guard = LIFECYCLE.lock().map_err(|_| WalError::LockError)?;
    stop_inner(app, mod_id)
}

fn stop_inner(app: Option<&AppHandle>, mod_id: &str) -> WalResult<()> {
    let target = {
        let mut map = SERVICES.lock().map_err(|_| WalError::LockError)?;
        if let Some(entry) = map.get_mut(mod_id) {
            entry.running = false;
            entry.pid = None;
            Some(entry.child.clone())
        } else {
            None
        }
    };

    if let Some(child_arc) = target {
        if let Some(mut child) = child_arc.lock().map_err(|_| WalError::LockError)?.take() {
            #[cfg(target_os = "macos")]
            macos::stop(&mut child);
            #[cfg(not(target_os = "macos"))]
            {
                terminate_pid_tree(child.id());
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        info!("已停止 Mod 服务: {}", mod_id);
        if let Some(app_handle) = app {
            let _ = app_handle.emit("service-status-changed", mod_id.to_string());
        }
    }
    Ok(())
}

pub fn stop_all(app: Option<&AppHandle>) {
    let Ok(_guard) = LIFECYCLE.lock() else { return };
    let ids: Vec<String> = SERVICES
        .lock()
        .map(|map| map.keys().cloned().collect())
        .unwrap_or_default();
    for id in ids {
        let _ = stop_inner(app, &id);
    }
}

pub fn start_service(
    app: &AppHandle,
    app_data_dir: &Path,
    req: StartServiceRequest,
) -> WalResult<ServiceStatusDto> {
    let _guard = LIFECYCLE.lock().map_err(|_| WalError::LockError)?;
    stop_inner(Some(app), &req.mod_id)?;

    let cfg = get_or_init_config(app_data_dir, &req.mod_id, req.port)?;
    let mod_dir = req
        .source_dir
        .clone()
        .unwrap_or_else(|| app_data_dir.join("themes").to_string_lossy().to_string());

    let command = expand_placeholders(
        &req.command,
        &req.mod_id,
        cfg.port,
        &cfg.token,
        &cfg.data_dir,
        &mod_dir,
    );
    let args: Vec<String> = req
        .args
        .iter()
        .map(|a| {
            expand_placeholders(
                a,
                &req.mod_id,
                cfg.port,
                &cfg.token,
                &cfg.data_dir,
                &mod_dir,
            )
        })
        .collect();
    let cwd = req
        .cwd
        .as_deref()
        .map(|c| {
            expand_placeholders(
                c,
                &req.mod_id,
                cfg.port,
                &cfg.token,
                &cfg.data_dir,
                &mod_dir,
            )
        })
        .unwrap_or_else(|| mod_dir.clone());

    let spawn = || -> std::io::Result<Child> {
        if !cwd.is_empty() && !Path::new(&cwd).is_dir() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                format!("找不到服务目录 {cwd}，请重新导入完整的 Mod 目录"),
            ));
        }
        #[cfg(target_os = "macos")]
        let mut cmd = {
            let path = req.env.get("PATH").map(|v| {
                expand_placeholders(
                    v,
                    &req.mod_id,
                    cfg.port,
                    &cfg.token,
                    &cfg.data_dir,
                    &mod_dir,
                )
            });
            macos::command(
                &command,
                Path::new(if cwd.is_empty() { "." } else { &cwd }),
                path.as_deref(),
                req.env
                    .get("WAL_NODE_REQUIRE_FTS5")
                    .is_some_and(|v| v == "1"),
            )?
        };
        #[cfg(not(target_os = "macos"))]
        let mut cmd = Command::new(&command);
        cmd.args(&args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if !cwd.is_empty() {
            cmd.current_dir(&cwd);
        }

        cmd.env("WAL_MOD_ID", &req.mod_id)
            .env("WAL_SERVICE_PORT", cfg.port.to_string())
            .env("WAL_SERVICE_TOKEN", &cfg.token)
            .env("WAL_SERVICE_DATA_DIR", &cfg.data_dir)
            .env("WAL_MOD_DIR", &mod_dir);

        for (k, v) in &req.env {
            let val = expand_placeholders(
                v,
                &req.mod_id,
                cfg.port,
                &cfg.token,
                &cfg.data_dir,
                &mod_dir,
            );
            cmd.env(k, val);
        }

        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        cmd.spawn()
    };
    let mut child = match spawn() {
        Ok(c) => c,
        Err(err) => {
            let msg = format!("启动服务失败 ({}): {}", command, err);
            let logs = Arc::new(Mutex::new(VecDeque::from([msg.clone()])));
            let failed = ManagedService {
                mod_id: req.mod_id.clone(),
                pid: None,
                port: cfg.port,
                data_dir: cfg.data_dir.clone(),
                running: false,
                started_at: None,
                last_error: Some(msg.clone()),
                child: Arc::new(Mutex::new(None)),
                logs,
            };
            let dto = snapshot_service(&failed);
            if let Ok(mut map) = SERVICES.lock() {
                map.insert(req.mod_id.clone(), failed);
            }
            info!("{}", msg);
            let _ = app.emit("service-status-changed", req.mod_id);
            return Ok(dto);
        }
    };

    let pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let logs = Arc::new(Mutex::new(VecDeque::with_capacity(MAX_LOG_LINES)));
    let child_arc = Arc::new(Mutex::new(Some(child)));

    let managed = ManagedService {
        mod_id: req.mod_id.clone(),
        pid: Some(pid),
        port: cfg.port,
        data_dir: cfg.data_dir.clone(),
        running: true,
        started_at: Some(now_millis()),
        last_error: None,
        child: child_arc.clone(),
        logs: logs.clone(),
    };
    let dto = snapshot_service(&managed);

    {
        let mut map = SERVICES.lock().map_err(|_| WalError::LockError)?;
        map.insert(req.mod_id.clone(), managed);
    }

    info!(
        "已启动 Mod 服务: {} (PID {}, 端口 {})",
        req.mod_id, pid, cfg.port
    );
    let _ = app.emit("service-status-changed", req.mod_id.clone());

    if let Some(out) = stdout {
        let app_h = app.clone();
        let logs_h = logs.clone();
        let mod_id = req.mod_id.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(out);
            for line in reader.lines().map_while(Result::ok) {
                push_log(&logs_h, line.clone());
                let _ = app_h.emit(
                    "service-log",
                    ServiceLogEvent {
                        mod_id: mod_id.clone(),
                        stream: "stdout".to_string(),
                        line,
                    },
                );
            }
        });
    }

    if let Some(err_stream) = stderr {
        let app_h = app.clone();
        let logs_h = logs.clone();
        let mod_id = req.mod_id.clone();
        std::thread::spawn(move || {
            let reader = BufReader::new(err_stream);
            for line in reader.lines().map_while(Result::ok) {
                let tagged = format!("[stderr] {}", line);
                push_log(&logs_h, tagged.clone());
                let _ = app_h.emit(
                    "service-log",
                    ServiceLogEvent {
                        mod_id: mod_id.clone(),
                        stream: "stderr".to_string(),
                        line: tagged,
                    },
                );
            }
        });
    }

    // 监视进程退出状态
    {
        let app_h = app.clone();
        let mod_id = req.mod_id.clone();
        let child_watch = child_arc;
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(500));
            let exited = {
                let Ok(mut guard) = child_watch.lock() else {
                    break;
                };
                match guard.as_mut() {
                    Some(c) => match c.try_wait() {
                        Ok(Some(status)) => {
                            #[cfg(target_os = "macos")]
                            macos::cleanup_descendants(pid);
                            *guard = None;
                            Some(status)
                        }
                        Ok(None) => None,
                        Err(_) => {
                            *guard = None;
                            break;
                        }
                    },
                    None => break,
                }
            };

            if let Some(status) = exited {
                let mut should_emit = false;
                if let Ok(mut map) = SERVICES.lock() {
                    if let Some(entry) = map.get_mut(&mod_id) {
                        if entry.pid == Some(pid) && entry.running {
                            entry.running = false;
                            entry.pid = None;
                            if !status.success() {
                                entry.last_error = Some(format!("进程异常退出 ({})", status));
                            }
                            should_emit = true;
                        }
                    }
                }
                if should_emit {
                    info!("Mod 服务已退出: {} ({})", mod_id, status);
                    let _ = app_h.emit("service-status-changed", mod_id);
                }
                break;
            }
        });
    }

    Ok(dto)
}

/// 由 WAL Rust 端代为向本机 127.0.0.1 托管服务发起管理请求（自动携带服务管理令牌，无需放开浏览器 CORS）。
pub async fn admin_http_request(
    app_data_dir: &Path,
    mod_id: &str,
    method: &str,
    path: &str,
    body: Option<String>,
) -> WalResult<LocalHttpResponse> {
    let cfg = get_or_init_config(app_data_dir, mod_id, None)?;
    let addr = format!("127.0.0.1:{}", cfg.port);
    let mut stream = tokio::net::TcpStream::connect(&addr)
        .await
        .map_err(|_| WalError::IoError)?;

    let payload = body.unwrap_or_default();
    let safe_path = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{}", path)
    };
    let req = format!(
        "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n{}: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        method.to_uppercase(),
        safe_path,
        cfg.port,
        SERVICE_TOKEN_HEADER,
        cfg.token,
        payload.len(),
        payload
    );

    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|_| WalError::IoError)?;

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .await
        .map_err(|_| WalError::IoError)?;

    let text = String::from_utf8_lossy(&raw).to_string();
    let (head, body_part) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(500);

    // 若服务端返回 chunked 编码，解码为明文 JSON
    let is_chunked = head.lines().any(|l| {
        l.to_ascii_lowercase().contains("transfer-encoding")
            && l.to_ascii_lowercase().contains("chunked")
    });
    let decoded_body = if is_chunked {
        decode_chunked(body_part)
    } else {
        body_part.to_string()
    };

    Ok(LocalHttpResponse {
        status,
        body: decoded_body,
    })
}

fn decode_chunked(input: &str) -> String {
    let mut out = String::new();
    let mut rest = input;
    while let Some((size_line, after_size)) = rest.split_once("\r\n") {
        let Ok(size) = usize::from_str_radix(size_line.trim(), 16) else {
            break;
        };
        if size == 0 {
            break;
        }
        if after_size.len() < size {
            out.push_str(after_size);
            break;
        }
        out.push_str(&after_size[..size]);
        rest = after_size[size..].strip_prefix("\r\n").unwrap_or("");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_windows_netstat_listening_pids_for_exact_port() {
        let sample = "\
  TCP    0.0.0.0:18080          0.0.0.0:0              LISTENING       12345\r\n\
  TCP    127.0.0.1:18080        0.0.0.0:0              LISTENING       12345\r\n\
  TCP    127.0.0.1:18080        127.0.0.1:54321        ESTABLISHED     99999\r\n\
  TCP    127.0.0.1:180800       0.0.0.0:0              LISTENING       77777\r\n\
  TCP    [::1]:18080            [::]:0                 LISTENING       23456\r\n";

        assert_eq!(
            parse_netstat_listening_pids(sample, 18080),
            vec![12345, 23456]
        );
        assert!(parse_netstat_listening_pids(sample, 18081).is_empty());
    }

    #[test]
    fn parses_unix_lsof_pids() {
        let sample = "p1024\nf12\np2048\np1024\n";
        assert_eq!(parse_lsof_pids(sample), vec![1024, 2048]);
    }

    #[test]
    fn detects_free_vs_bound_loopback_port() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("bind ephemeral port");
        let port = listener.local_addr().expect("local addr").port();
        assert!(!is_port_available(port));
        drop(listener);
        assert!(is_port_available(port));
    }

    #[test]
    fn allocates_and_keeps_a_port_the_mod_does_not_declare() {
        let dir = tempfile::tempdir().unwrap();
        let first = get_or_init_config(dir.path(), "sample", None).unwrap();
        assert!(first.port > 0);
        let again = get_or_init_config(dir.path(), "sample", None).unwrap();
        assert_eq!((again.port, again.token), (first.port, first.token.clone()));
        let declared = get_or_init_config(dir.path(), "sample", Some(18080)).unwrap();
        assert_eq!((declared.port, declared.token), (18080, first.token));
    }

    #[tokio::test]
    async fn manages_a_service_with_the_generic_token_header() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let port = listener.local_addr().unwrap().port();
        let dir = tempfile::tempdir().unwrap();
        let cfg = get_or_init_config(dir.path(), "sample", Some(port)).unwrap();
        let service = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"{\"region\":\"cn\"}") {
                let mut chunk = [0; 1024];
                let size = socket.read(&mut chunk).await.unwrap();
                assert!(size > 0, "request ended early");
                request.extend_from_slice(&chunk[..size]);
            }
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
                .await
                .unwrap();
            String::from_utf8(request).unwrap()
        });
        let body = Some("{\"region\":\"cn\"}".to_string());
        let response = admin_http_request(dir.path(), "sample", "put", "/settings", body)
            .await
            .unwrap();
        assert_eq!((response.status, response.body.as_str()), (200, "{}"));
        let request = service.await.unwrap();
        assert!(request.starts_with("PUT /settings HTTP/1.1\r\n"));
        assert!(request.contains(&format!("\r\nX-WAL-Service-Token: {}\r\n", cfg.token)));
    }
}
