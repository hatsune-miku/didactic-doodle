use std::{
    collections::{HashMap, VecDeque},
    io::{BufRead, BufReader},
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

const MAX_LOG_LINES: usize = 200;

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
        port: default_port.unwrap_or(19533),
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
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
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
    let target = {
        let mut map = SERVICES.lock().map_err(|_| WalError::LockError)?;
        if let Some(entry) = map.get_mut(mod_id) {
            entry.running = false;
            let pid = entry.pid.take();
            let child = entry.child.clone();
            Some((pid, child))
        } else {
            None
        }
    };

    if let Some((pid, child_arc)) = target {
        if let Some(pid) = pid {
            terminate_pid_tree(pid);
        }
        if let Ok(mut child_opt) = child_arc.lock() {
            if let Some(mut child) = child_opt.take() {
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
    let ids: Vec<String> = SERVICES
        .lock()
        .map(|map| map.keys().cloned().collect())
        .unwrap_or_default();
    for id in ids {
        let _ = stop_service(app, &id);
    }
}

pub fn start_service(
    app: &AppHandle,
    app_data_dir: &Path,
    req: StartServiceRequest,
) -> WalResult<ServiceStatusDto> {
    let _ = stop_service(Some(app), &req.mod_id);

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
        .map(|a| expand_placeholders(a, &req.mod_id, cfg.port, &cfg.token, &cfg.data_dir, &mod_dir))
        .collect();
    let cwd = req
        .cwd
        .as_deref()
        .map(|c| expand_placeholders(c, &req.mod_id, cfg.port, &cfg.token, &cfg.data_dir, &mod_dir))
        .unwrap_or_else(|| mod_dir.clone());

    let mut cmd = Command::new(&command);
    cmd.args(&args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if !cwd.is_empty() && Path::new(&cwd).exists() {
        cmd.current_dir(&cwd);
    }

    cmd.env("WAL_MOD_ID", &req.mod_id)
        .env("WAL_SERVICE_PORT", cfg.port.to_string())
        .env("WAL_SERVICE_TOKEN", &cfg.token)
        .env("WAL_SERVICE_DATA_DIR", &cfg.data_dir)
        .env("WAL_MOD_DIR", &mod_dir);

    for (k, v) in &req.env {
        let val = expand_placeholders(v, &req.mod_id, cfg.port, &cfg.token, &cfg.data_dir, &mod_dir);
        cmd.env(k, val);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match cmd.spawn() {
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

    info!("已启动 Mod 服务: {} (PID {}, 端口 {})", req.mod_id, pid, cfg.port);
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
        "{} {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nX-FMS-Admin-Token: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        method.to_uppercase(),
        safe_path,
        cfg.port,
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
    let is_chunked = head
        .lines()
        .any(|l| l.to_ascii_lowercase().contains("transfer-encoding") && l.to_ascii_lowercase().contains("chunked"));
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
