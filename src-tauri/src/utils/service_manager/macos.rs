use std::{
    collections::HashSet,
    env,
    ffi::{OsStr, OsString},
    fs, io,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

// Finder normally supplies only system paths. Never source a login shell or
// mutate WAL's process-wide PATH when starting a Mod.
fn service_paths(inherited: &OsStr, home: Option<&Path>, nvm: Option<&Path>) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |dir: PathBuf| {
        if dir.is_absolute() && dir.is_dir() && seen.insert(dir.clone()) {
            paths.push(dir);
        }
    };
    for dir in env::split_paths(inherited) {
        add(dir);
    }
    for dir in [
        "/opt/homebrew/bin",
        "/opt/homebrew/opt/node@24/bin",
        "/opt/homebrew/opt/node@22/bin",
        "/opt/homebrew/opt/ffmpeg/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ] {
        add(dir.into());
    }
    if let Some(home) = home {
        for dir in [
            ".volta/bin",
            ".local/bin",
            ".asdf/shims",
            ".local/share/mise/shims",
        ] {
            add(home.join(dir));
        }
        let root = nvm.map(Path::to_owned).unwrap_or_else(|| home.join(".nvm"));
        let mut versions = Vec::new();
        if let Ok(entries) = fs::read_dir(root.join("versions/node")) {
            for entry in entries.flatten() {
                let name = entry.file_name();
                let Some(version) = name.to_str().and_then(|s| s.strip_prefix('v')) else {
                    continue;
                };
                let numbers: Result<Vec<_>, _> =
                    version.split('.').map(str::parse::<u32>).collect();
                if let Ok(parts) = numbers {
                    if parts.len() == 3 {
                        versions.push((parts, entry.path().join("bin")));
                    }
                }
            }
        }
        versions.sort_unstable_by(|a, b| b.0.cmp(&a.0));
        for (_, dir) in versions {
            add(dir);
        }
    }
    paths
}

// A version string alone doesn't guarantee that this build includes FTS5.
const SQLITE_PROBE: &str = r#"
const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 16)) process.exit(1)
const db = new (require('node:sqlite').DatabaseSync)(':memory:')
db.exec("CREATE VIRTUAL TABLE probe USING fts5(body, tokenize='trigram')")
db.close()
"#;

fn select_node(paths: &[PathBuf], path: &OsStr, cwd: &Path) -> io::Result<PathBuf> {
    let mut checked = HashSet::new();
    let deadline = Instant::now() + Duration::from_secs(6);
    for dir in paths {
        let binary = dir.join("node");
        let Ok(real) = binary.canonicalize() else {
            continue;
        };
        if !checked.insert(real) {
            continue;
        }
        let mut probe = Command::new(&binary);
        probe
            .args(["-e", SQLITE_PROBE])
            .current_dir(cwd)
            .env("PATH", path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0);
        let Ok(mut child) = probe.spawn() else {
            continue;
        };
        let until = deadline.min(Instant::now() + Duration::from_secs(2));
        loop {
            match child.try_wait() {
                Ok(Some(status)) if status.success() => return Ok(binary),
                Ok(Some(_)) => break,
                Ok(None) if Instant::now() < until => thread::sleep(Duration::from_millis(25)),
                _ => {
                    kill_group(child.id(), libc::SIGKILL);
                    let _ = child.wait();
                    break;
                }
            }
        }
        if Instant::now() >= deadline {
            break;
        }
    }
    Err(io::Error::new(io::ErrorKind::NotFound,
        "未找到可用的 Node.js。请安装带 SQLite FTS5 的 Node.js 24 或 22.16 以上的 22.x 版本，再重启服务。"))
}

pub(super) fn command(
    program: &str,
    cwd: &Path,
    explicit_path: Option<&str>,
    require_fts: bool,
) -> io::Result<Command> {
    let inherited = env::var_os("PATH").unwrap_or_default();
    let home = env::var_os("HOME").map(PathBuf::from);
    let nvm = env::var_os("NVM_DIR").map(PathBuf::from);
    let (paths, path) = if let Some(value) = explicit_path {
        (
            env::split_paths(value)
                .filter(|p| p.is_absolute())
                .collect(),
            OsString::from(value),
        )
    } else {
        let paths = service_paths(&inherited, home.as_deref(), nvm.as_deref());
        let path = env::join_paths(&paths).map_err(io::Error::other)?;
        (paths, path)
    };
    let mut cmd = if program == "node" && require_fts {
        Command::new(select_node(&paths, &path, cwd)?)
    } else {
        Command::new(program)
    };
    cmd.env("PATH", path).process_group(0);
    Ok(cmd)
}

// Only use this for children WAL created with process_group(0). A port
// occupant selected by the user must never take its process group with it.
fn kill_group(pid: u32, signal: i32) -> bool {
    let Ok(group) = i32::try_from(pid) else {
        return false;
    };
    if group <= 1 {
        return false;
    }
    // SAFETY: killpg takes integer arguments only. Group 0 (our own) is excluded.
    unsafe { libc::killpg(group, signal) == 0 }
}

pub(super) fn stop(child: &mut Child) {
    let pid = child.id();
    kill_group(pid, libc::SIGTERM);
    let until = Instant::now() + Duration::from_millis(800);
    while Instant::now() < until {
        if matches!(child.try_wait(), Ok(Some(_))) && !kill_group(pid, 0) {
            return;
        }
        thread::sleep(Duration::from_millis(25));
    }
    kill_group(pid, libc::SIGKILL);
    let _ = child.kill();
    let _ = child.wait();
}

pub(super) fn cleanup_descendants(pid: u32) {
    kill_group(pid, libc::SIGKILL);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn finder_paths_preserve_order_and_handle_spaces_and_nvm_versions() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("Test User");
        let make = |name: &str| {
            let dir = home.join(name);
            fs::create_dir_all(&dir).unwrap();
            dir
        };
        let inherited = make("tools/bin");
        let older = make(".nvm/versions/node/v22.9.0/bin");
        let newer = make(".nvm/versions/node/v22.16.0/bin");
        let hidden = make(".nvm/versions/node/not-a-version/bin");
        let input = env::join_paths([inherited.as_path(), Path::new("."), &inherited]).unwrap();
        let paths = service_paths(&input, Some(&home), None);
        assert_eq!(paths[0], inherited);
        assert_eq!(paths.iter().filter(|p| **p == inherited).count(), 1);
        assert!(paths.ends_with(&[newer, older]));
        assert!(!paths.contains(&hidden));
        assert!(paths.iter().all(|p| p.is_absolute()));
    }

    #[test]
    fn respects_explicit_path_and_skips_failing_node() {
        let root = tempfile::tempdir().unwrap();
        let bad = root.path().join("too old");
        let good = root.path().join("works");
        fs::create_dir(&bad).unwrap();
        fs::create_dir(&good).unwrap();
        symlink("/usr/bin/false", bad.join("node")).unwrap();
        symlink("/usr/bin/true", good.join("node")).unwrap();
        assert!(command("node", root.path(), bad.to_str(), true).is_err());
        let path = env::join_paths([&bad, &good]).unwrap();
        let cmd = command("node", root.path(), path.to_str(), true).unwrap();
        assert_eq!(Path::new(cmd.get_program()), good.join("node"));
        let cmd = command("node", root.path(), bad.to_str(), false).unwrap();
        assert_eq!(cmd.get_program(), "node");
    }

    #[test]
    fn stopping_a_managed_group_also_releases_a_descendant_listener() {
        use std::io::{BufRead, BufReader};
        use std::net::TcpListener;
        let mut cmd = command("/bin/sh", Path::new("."), None, false).unwrap();
        let mut child = cmd
            .args([
                "-c",
                r#"
            /usr/bin/python3 -c 'import socket, time
s = socket.socket()
s.bind(("127.0.0.1", 0))
s.listen()
print(s.getsockname()[1], flush=True)
time.sleep(15)' &
            wait
        "#,
            ])
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let port: u16 = line.trim().parse().unwrap();
        assert!(TcpListener::bind(("127.0.0.1", port)).is_err());
        stop(&mut child);
        assert!(TcpListener::bind(("127.0.0.1", port)).is_ok());
    }
}
