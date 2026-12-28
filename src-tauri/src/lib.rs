use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, RunEvent, WindowEvent,
};

use crate::{
    error::{make_tauri_result, WalResult},
    shared::lark_helper_session,
    utils::{
        lark::{find::LarkFinder, wrappers::session},
        log::logger,
        platform::process,
        service_manager::{
            self, LocalHttpResponse, PortStatusDto, ServiceRuntimeConfig, ServiceStatusDto,
            StartServiceRequest,
        },
        theme_store,
    },
};

pub mod error;
pub mod shared;
pub mod utils;

#[tauri::command]
async fn is_lark_running() -> Result<bool, String> {
    blocking(|| with_lark_path(process::is_running)).await
}

#[tauri::command]
async fn kill_lark() -> Result<(), String> {
    blocking(|| {
        let _operation = crate::shared::lock_lark_operation()?;
        with_lark_path(process::kill)
    })
    .await
}

#[tauri::command]
async fn wait_until_lark_ended() -> Result<(), String> {
    while is_lark_running().await? {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    Ok(())
}

#[tauri::command]
async fn launch_lark() -> Result<(), String> {
    blocking(|| {
        let _operation = crate::shared::lock_lark_operation()?;
        with_lark_path(process::launch)
    })
    .await
}

fn with_lark_path<T>(callback: impl FnOnce(&std::path::Path) -> WalResult<T>) -> WalResult<T> {
    let path = lark_helper_session(|helper| helper.locate())?;
    callback(std::path::Path::new(&path))
}

async fn blocking<T: Send + 'static>(
    callback: impl FnOnce() -> WalResult<T> + Send + 'static,
) -> Result<T, String> {
    let result = tauri::async_runtime::spawn_blocking(callback)
        .await
        .map_err(|error| error.to_string())?;
    make_tauri_result(result)
}

#[tauri::command]
fn get_lark_base_path() -> Result<String, String> {
    make_tauri_result(lark_helper_session(|helper| helper.locate()))
}

#[tauri::command]
fn create_lark_session() -> Result<String, String> {
    let session = make_tauri_result(session::create_lark_session())?;
    let session = session.lock().map_err(|error| error.to_string())?;
    Ok(session.id().to_owned())
}

#[tauri::command]
fn close_lark_session(id: String) -> Result<(), String> {
    make_tauri_result(session::close_lark_session(&id))
}

#[tauri::command]
async fn invoke_lark_session(
    id: String,
    command: String,
    args: Vec<String>,
) -> Result<String, String> {
    blocking(move || session::interpret_command(&id, &command, args)).await
}

fn app_data_dir(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    app.path()
        .app_data_dir()
        .map_err(|error| error.to_string())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct PickedThemeDto {
    suggested_id: String,
    content: String,
    source_path: Option<String>,
    source_dir: Option<String>,
}

/// 弹出文件选择框并读取选中 YAML 的内容（不写入托管目录）。返回内容与回退 id；取消时返回 null。
#[tauri::command]
async fn pick_theme_file(app: AppHandle) -> Result<Option<PickedThemeDto>, String> {
    use tauri_plugin_dialog::DialogExt;

    let picked = app
        .dialog()
        .file()
        .add_filter("Wal Mod", &["yaml", "yml"])
        .blocking_pick_file();

    let Some(file_path) = picked else {
        return Ok(None);
    };

    let src = file_path
        .into_path()
        .map_err(|error| format!("无法读取所选文件路径: {error}"))?;
    let picked = theme_store::read_source(&src).map_err(|error| error.to_string())?;
    Ok(Some(PickedThemeDto {
        suggested_id: picked.suggested_id,
        content: picked.content,
        source_path: picked.source_path,
        source_dir: picked.source_dir,
    }))
}

#[tauri::command]
fn check_theme_source(
    app: AppHandle,
    mod_id: String,
    file_name: String,
    source_path: Option<String>,
    source_dir: Option<String>,
) -> Result<theme_store::ThemeSourceStatus, String> {
    let dir = app_data_dir(&app)?;
    Ok(theme_store::check_theme_source(
        &dir,
        &mod_id,
        &file_name,
        source_path.as_deref(),
        source_dir.as_deref(),
    ))
}

#[tauri::command]
fn read_source_theme_file(source_path: String) -> Result<PickedThemeDto, String> {
    let picked = theme_store::read_source(std::path::Path::new(&source_path))
        .map_err(|error| error.to_string())?;
    Ok(PickedThemeDto {
        suggested_id: picked.suggested_id,
        content: picked.content,
        source_path: picked.source_path,
        source_dir: picked.source_dir,
    })
}

/// 按 id 派生文件名写入托管目录（同名覆盖），返回实际文件名。
#[tauri::command]
fn save_theme(app: AppHandle, id: String, content: String) -> Result<String, String> {
    let dir = app_data_dir(&app)?;
    theme_store::save_theme(&dir, &id, &content).map_err(|error| error.to_string())
}

/// 从托管目录新鲜读取一个 Mod 文件（始终读盘，外部编辑后立即生效）
#[tauri::command]
fn read_theme(app: AppHandle, file_name: String) -> Result<String, String> {
    let dir = app_data_dir(&app)?;
    theme_store::read_theme(&dir, &file_name).map_err(|error| error.to_string())
}

#[tauri::command]
fn delete_theme(app: AppHandle, file_name: String) -> Result<(), String> {
    let dir = app_data_dir(&app)?;
    theme_store::delete_theme(&dir, &file_name).map_err(|error| error.to_string())
}

#[tauri::command]
fn read_theme_manifest(app: AppHandle) -> Result<String, String> {
    let dir = app_data_dir(&app)?;
    theme_store::read_manifest(&dir).map_err(|error| error.to_string())
}

#[tauri::command]
fn write_theme_manifest(app: AppHandle, content: String) -> Result<(), String> {
    let dir = app_data_dir(&app)?;
    theme_store::write_manifest(&dir, &content).map_err(|error| error.to_string())
}

#[tauri::command]
fn get_or_init_service_config(
    app: AppHandle,
    mod_id: String,
    default_port: Option<u16>,
) -> Result<ServiceRuntimeConfig, String> {
    let dir = app_data_dir(&app)?;
    make_tauri_result(service_manager::get_or_init_config(
        &dir,
        &mod_id,
        default_port,
    ))
}

#[tauri::command]
async fn start_mod_service(
    app: AppHandle,
    request: StartServiceRequest,
) -> Result<ServiceStatusDto, String> {
    let dir = app_data_dir(&app)?;
    blocking(move || service_manager::start_service(&app, &dir, request)).await
}

#[tauri::command]
async fn stop_mod_service(app: AppHandle, mod_id: String) -> Result<(), String> {
    blocking(move || service_manager::stop_service(Some(&app), &mod_id)).await
}

#[tauri::command]
fn list_mod_services() -> Vec<ServiceStatusDto> {
    service_manager::list_services()
}

#[tauri::command]
async fn check_mod_service_port(
    app: AppHandle,
    mod_id: String,
    default_port: Option<u16>,
) -> Result<PortStatusDto, String> {
    let dir = app_data_dir(&app)?;
    blocking(move || service_manager::check_service_port(&dir, &mod_id, default_port)).await
}

#[tauri::command]
async fn release_mod_service_port(port: u16, pids: Vec<u32>) -> Result<Vec<u32>, String> {
    blocking(move || service_manager::release_port_occupants(port, pids)).await
}

#[tauri::command]
async fn mod_service_admin_request(
    app: AppHandle,
    mod_id: String,
    method: String,
    path: String,
    body: Option<String>,
) -> Result<LocalHttpResponse, String> {
    let dir = app_data_dir(&app)?;
    make_tauri_result(
        service_manager::admin_http_request(&dir, &mod_id, &method, &path, body).await,
    )
}

#[tauri::command]
async fn open_lark_install_directory() -> Result<(), String> {
    blocking(|| with_lark_path(process::reveal)).await
}

#[tauri::command]
fn open_directory(path: String) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let _ = tokio::process::Command::new("explorer.exe")
            .arg(path.as_str())
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = tokio::process::Command::new("open")
            .arg(path.as_str())
            .spawn();
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        let _ = tokio::process::Command::new("xdg-open")
            .arg(path.as_str())
            .spawn();
    }
    Ok(())
}

#[tauri::command]
async fn check_lark_write_access() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return blocking(|| {
        with_lark_path(|path| {
            use crate::utils::lark::macos::{access, installation::Installation};
            let installation = Installation::open(path)?;
            access::probe_directory(&installation.resources.join("webcontent"))?;
            Ok(())
        })
    })
    .await;
    #[cfg(not(target_os = "macos"))]
    Ok(())
}

#[tauri::command]
async fn open_app_management_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return blocking(crate::utils::lark::macos::access::open_settings).await;
    #[cfg(not(target_os = "macos"))]
    Err("此设置仅适用于 macOS".into())
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItemBuilder::with_id("tray-show", "显示主窗口").build(app)?;
    let quit_item = MenuItemBuilder::with_id("tray-quit", "退出 WAL").build(app)?;
    let menu = MenuBuilder::new(app)
        .items(&[&show_item, &quit_item])
        .build()?;

    let mut builder = TrayIconBuilder::with_id("wal-tray")
        .menu(&menu)
        .tooltip("WalAssistantLark")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-show" => show_main_window(app),
            "tray-quit" => {
                service_manager::stop_all(Some(app));
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        builder = builder.icon(icon);
    }

    builder.build(app)?;
    Ok(())
}

fn subscribe_log(app: &AppHandle) {
    let app_handle = tauri::AppHandle::clone(app);
    let _ = logger::subscribe_log(Box::new(move |message| {
        let _ = app_handle.emit("log-events", format!("[NATIVE] {}", message));
    }));
}

#[cfg(debug_assertions)]
fn setup_debug(app: &mut tauri::App) {
    let windows_map = app.webview_windows();
    let windows = windows_map.values().collect::<Vec<_>>();
    windows.iter().for_each(|w| w.open_devtools());
}

#[cfg(not(debug_assertions))]
fn setup_debug(_: &mut tauri::App) {
    println!("setup_release");
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    if tauri::is_dev() {
        setup_debug(app);
    }
    subscribe_log(app.handle());
    let _ = setup_tray(app.handle());
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(setup)
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if service_manager::has_running_services() {
                    api.prevent_close();
                    let _ = window.hide();
                    let _ = window
                        .app_handle()
                        .emit("log-events", "[NATIVE] 本地服务运行中，窗口已最小化到系统托盘");
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_lark_base_path,
            is_lark_running,
            kill_lark,
            launch_lark,
            wait_until_lark_ended,
            create_lark_session,
            invoke_lark_session,
            close_lark_session,
            open_lark_install_directory,
            open_directory,
            check_lark_write_access,
            open_app_management_settings,
            pick_theme_file,
            check_theme_source,
            read_source_theme_file,
            save_theme,
            read_theme,
            delete_theme,
            read_theme_manifest,
            write_theme_manifest,
            get_or_init_service_config,
            start_mod_service,
            stop_mod_service,
            list_mod_services,
            check_mod_service_port,
            release_mod_service_port,
            mod_service_admin_request,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            show_main_window(app_handle);
        }
        RunEvent::Exit => {
            service_manager::stop_all(Some(app_handle));
        }
        _ => {}
    });
}
