use std::{
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde::Serialize;

use crate::error::{WalError, WalResult};

/// 主题文件存放目录：<app_data>/themes
pub fn themes_dir(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("themes")
}

/// 清单文件：<app_data>/themes.json
pub fn manifest_file(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join("themes.json")
}

fn ensure_dir(dir: &Path) -> WalResult<()> {
    std::fs::create_dir_all(dir).map_err(|_| WalError::IoError)
}

/// 过滤掉文件名中的危险字符（路径分隔符、Windows 保留字符、控制字符）
fn sanitize_stem(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .filter(|c| !c.is_control())
        .collect();
    let trimmed = cleaned.trim().trim_matches('.').trim();
    if trimmed.is_empty() {
        "theme".to_string()
    } else {
        trimmed.to_string()
    }
}

/// 拒绝带路径分隔符 / 跨目录的文件名，防止越权访问
fn safe_join(dir: &Path, file_name: &str) -> WalResult<PathBuf> {
    if file_name.is_empty()
        || file_name.contains('/')
        || file_name.contains('\\')
        || file_name.contains("..")
    {
        return Err(WalError::IoError);
    }
    Ok(dir.join(file_name))
}

pub struct PickedTheme {
    /// 当 YAML 未提供 id 时回退使用的标识（源文件名去扩展名）。
    pub suggested_id: String,
    pub content: String,
    /// 源 YAML 完整路径，用于检测源文件更新并一键同步。
    pub source_path: Option<String>,
    /// 源 YAML 所在目录，供带本地服务的 Mod 解析相对脚本路径（${modDir}）。
    pub source_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeSourceStatus {
    pub has_source: bool,
    pub source_path: Option<String>,
    pub source_newer: bool,
    pub content_changed: bool,
}

/// 读取一个外部文件的内容，并给出回退 id（不写入托管目录）。
pub fn read_source(src: &Path) -> WalResult<PickedTheme> {
    let content = std::fs::read_to_string(src).map_err(|_| WalError::IoError)?;
    let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("theme");
    let source_path = src.to_str().map(|s| s.to_string());
    let source_dir = src
        .parent()
        .and_then(|p| p.to_str())
        .map(|s| s.to_string());
    Ok(PickedTheme {
        suggested_id: sanitize_stem(stem),
        content,
        source_path,
        source_dir,
    })
}

fn resolve_source_file(
    mod_id: &str,
    file_name: &str,
    source_path: Option<&str>,
    source_dir: Option<&str>,
) -> Option<PathBuf> {
    if let Some(p) = source_path {
        let candidate = PathBuf::from(p);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let dir = PathBuf::from(source_dir?);
    if !dir.is_dir() {
        return None;
    }
    let direct = dir.join(file_name);
    if direct.is_file() {
        return Some(direct);
    }
    // 兼容旧版清单仅存了 sourceDir：在源目录内查找声明了相同 id 的 YAML 文件
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return None;
    };
    let id_needle_a = format!("id: {}", mod_id);
    let id_needle_b = format!("id: '{}'", mod_id);
    let id_needle_c = format!("id: \"{}\"", mod_id);
    for entry in entries.flatten() {
        let path = entry.path();
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase());
        if !matches!(ext.as_deref(), Some("yaml" | "yml")) || !path.is_file() {
            continue;
        }
        if let Ok(content) = std::fs::read_to_string(&path) {
            for line in content.lines().take(20) {
                let trimmed = line.trim();
                if trimmed == id_needle_a || trimmed == id_needle_b || trimmed == id_needle_c {
                    return Some(path);
                }
            }
        }
    }
    None
}

fn file_mtime_millis(path: &Path) -> Option<u128> {
    std::fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis())
}

/// 比对源 YAML 与托管副本的新旧与内容差异。
pub fn check_theme_source(
    app_data_dir: &Path,
    mod_id: &str,
    file_name: &str,
    source_path: Option<&str>,
    source_dir: Option<&str>,
) -> ThemeSourceStatus {
    let Some(src) = resolve_source_file(mod_id, file_name, source_path, source_dir) else {
        return ThemeSourceStatus {
            has_source: false,
            source_path: None,
            source_newer: false,
            content_changed: false,
        };
    };

    let stored_path = match safe_join(&themes_dir(app_data_dir), file_name) {
        Ok(p) => p,
        Err(_) => {
            return ThemeSourceStatus {
                has_source: true,
                source_path: src.to_str().map(|s| s.to_string()),
                source_newer: false,
                content_changed: false,
            };
        }
    };

    let src_content = std::fs::read_to_string(&src).ok();
    let stored_content = std::fs::read_to_string(&stored_path).ok();
    let content_changed = match (src_content, stored_content) {
        (Some(a), Some(b)) => a.replace("\r\n", "\n") != b.replace("\r\n", "\n"),
        (Some(_), None) => true,
        _ => false,
    };
    let source_newer = match (file_mtime_millis(&src), file_mtime_millis(&stored_path)) {
        (Some(s), Some(t)) => s > t,
        _ => content_changed,
    };

    ThemeSourceStatus {
        has_source: true,
        source_path: src.to_str().map(|s| s.to_string()),
        source_newer,
        content_changed,
    }
}

/// 按 id 派生文件名（`<sanitized-id>.yaml`）写入托管目录，已存在则覆盖；返回实际文件名。
pub fn save_theme(app_data_dir: &Path, id: &str, content: &str) -> WalResult<String> {
    let dir = themes_dir(app_data_dir);
    ensure_dir(&dir)?;
    let file_name = format!("{}.yaml", sanitize_stem(id));
    let path = safe_join(&dir, &file_name)?;
    std::fs::write(&path, content).map_err(|_| WalError::IoError)?;
    Ok(file_name)
}

/// 从托管目录新鲜读取一个主题文件（始终读盘，不经任何缓存）
pub fn read_theme(app_data_dir: &Path, file_name: &str) -> WalResult<String> {
    let dir = themes_dir(app_data_dir);
    let path = safe_join(&dir, file_name)?;
    std::fs::read_to_string(&path).map_err(|_| WalError::IoError)
}

pub fn delete_theme(app_data_dir: &Path, file_name: &str) -> WalResult<()> {
    let dir = themes_dir(app_data_dir);
    let path = safe_join(&dir, file_name)?;
    if path.exists() {
        std::fs::remove_file(&path).map_err(|_| WalError::IoError)?;
    }
    Ok(())
}

/// 读取清单；不存在时返回空清单
pub fn read_manifest(app_data_dir: &Path) -> WalResult<String> {
    let path = manifest_file(app_data_dir);
    if !path.exists() {
        return Ok("{\"themes\":[]}".to_string());
    }
    std::fs::read_to_string(&path).map_err(|_| WalError::IoError)
}

pub fn write_manifest(app_data_dir: &Path, content: &str) -> WalResult<()> {
    ensure_dir(app_data_dir)?;
    let path = manifest_file(app_data_dir);
    std::fs::write(&path, content).map_err(|_| WalError::IoError)
}
