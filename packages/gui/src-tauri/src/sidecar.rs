use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::thread;
use tauri::{AppHandle, Emitter, Manager};

/// Sidecar state managed by Tauri.
pub struct SidecarState {
    inner: Mutex<Option<SidecarInner>>,
}

struct SidecarInner {
    stdin: std::process::ChildStdin,
    pid: u32,
}

impl SidecarState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(None),
        }
    }
}

/// The command that starts the sidecar from the source tree that built the app.
///
/// Node runs it directly, with tsx as a loader: `node_modules/.bin/tsx` is a
/// shell script that Windows cannot start, and it would add a second process.
fn sidecar_command() -> Command {
    // The gui package, where `tsx` is declared and `sidecar/` lives.
    let gui_dir = concat!(env!("CARGO_MANIFEST_DIR"), "/..");
    let mut command = Command::new("node");
    command
        .args(["--import", "tsx", "sidecar/index.ts"])
        .current_dir(gui_dir);
    command
}

/// Kill a process by PID (cross-platform).
fn kill_pid(pid: u32) {
    #[cfg(unix)]
    {
        let _ = Command::new("kill").arg(pid.to_string()).status();
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .status();
    }
}

/// Spawn the sidecar process and return its PID.
#[tauri::command]
pub async fn sidecar_spawn(app: AppHandle) -> Result<u32, String> {
    let state = app.state::<SidecarState>();
    let mut guard = state.inner.lock().map_err(|e| e.to_string())?;

    // Kill existing sidecar if any
    if let Some(existing) = guard.take() {
        kill_pid(existing.pid);
        drop(existing.stdin);
    }

    let mut command = sidecar_command();
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to spawn sidecar ({command:?}): {e}"))?;

    let pid = child.id();
    let stdin = child
        .stdin
        .take()
        .ok_or("Failed to capture sidecar stdin")?;
    let stdout = child
        .stdout
        .take()
        .ok_or("Failed to capture sidecar stdout")?;
    let stderr = child
        .stderr
        .take()
        .ok_or("Failed to capture sidecar stderr")?;

    // Forward stdout line by line to frontend
    let app_stdout = app.clone();
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            let _ = app_stdout.emit("sidecar-stdout", &line);
        }
    });

    // Forward stderr line by line to frontend
    let app_stderr = app.clone();
    thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines().map_while(Result::ok) {
            let _ = app_stderr.emit("sidecar-stderr", &line);
        }
    });

    // Monitor thread: wait for child to exit, then emit exit event
    let app_exit = app.clone();
    thread::spawn(move || {
        let status = child.wait();
        let code = status.ok().and_then(|s| s.code());
        let _ = app_exit.emit("sidecar-exit", code);
    });

    *guard = Some(SidecarInner { stdin, pid });
    Ok(pid)
}

/// Send a message to the sidecar's stdin.
#[tauri::command]
pub async fn sidecar_send(app: AppHandle, message: String) -> Result<(), String> {
    let state = app.state::<SidecarState>();
    let mut guard = state.inner.lock().map_err(|e| e.to_string())?;

    match guard.as_mut() {
        Some(inner) => {
            inner
                .stdin
                .write_all(message.as_bytes())
                .map_err(|e| format!("Failed to write to sidecar: {e}"))?;
            inner
                .stdin
                .flush()
                .map_err(|e| format!("Failed to flush sidecar stdin: {e}"))
        }
        None => Err("Sidecar is not running".into()),
    }
}

/// Kill the sidecar process.
#[tauri::command]
pub async fn sidecar_kill(app: AppHandle) -> Result<(), String> {
    let state = app.state::<SidecarState>();
    let mut guard = state.inner.lock().map_err(|e| e.to_string())?;

    if let Some(existing) = guard.take() {
        kill_pid(existing.pid);
        drop(existing.stdin);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sidecar_command_answers_a_handshake() {
        let mut child = sidecar_command()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the sidecar starts");
        let request =
            r#"{"jsonrpc":"2.0","id":1,"method":"handshake","params":{"version":"1.0.0"}}"#;
        let mut stdin = child.stdin.take().unwrap();
        writeln!(stdin, "{request}").expect("the sidecar reads");

        // The app keeps stdin open, so the answer must come before it closes.
        let answer = BufReader::new(child.stdout.take().unwrap())
            .lines()
            .map(|line| serde_json::from_str::<serde_json::Value>(&line.unwrap()).unwrap())
            .find(|message| message["method"] != "heartbeat")
            .expect("the sidecar answers");
        assert_eq!(answer["id"], 1);
        assert_eq!(answer["result"]["version"], "1.0.0");

        drop(stdin);
        assert!(child.wait().expect("the sidecar stops").success());
    }
}
