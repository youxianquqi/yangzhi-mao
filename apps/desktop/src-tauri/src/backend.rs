use std::env;
use std::error::Error;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use tauri::Manager;

pub struct Backend {
    port: u16,
    child: Option<Child>,
    #[cfg(windows)]
    job: windows_job::Job,
}

impl Backend {
    pub fn start(app: &tauri::AppHandle, safe_mode: bool) -> Result<Self, Box<dyn Error>> {
        let (root, launcher, node, development) = backend_paths(app)?;
        let data = match env::var_os("DATA_DIR").filter(|value| !value.is_empty()) {
            Some(value) => root.join(value),
            None if development => root.join("data"),
            None => app.path().app_local_data_dir()?.join("data"),
        };
        // The readiness record comes from our child's stdout, not from whichever
        // process might win the release/bind race on the assigned port.
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let address = listener.local_addr()?;
        drop(listener);

        let mut command = Command::new(node);
        command
            .arg(node_path(&launcher))
            .current_dir(node_path(&root))
            .env("PORT", address.port().to_string())
            .env("DATA_DIR", node_path(&data))
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env_remove("NODE_CHANNEL_FD")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        if safe_mode {
            command.env("SAFE_MODE", "1");
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }

        #[cfg(windows)]
        let job = windows_job::Job::new()?;
        let mut child = command.spawn()?;
        #[cfg(windows)]
        if let Err(error) = job.attach(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error.into());
        }

        let mut backend = Self {
            port: address.port(),
            child: Some(child),
            #[cfg(windows)]
            job,
        };
        let child = backend
            .child
            .as_mut()
            .ok_or_else(|| io::Error::other("missing backend child"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("missing backend stdout"))?;
        let ready_line = format!("WRITE_DESKTOP_READY http://{}", address);
        let (ready_tx, ready_rx) = mpsc::channel();
        thread::Builder::new()
            .name("write-backend-readiness".into())
            .spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    if line == ready_line {
                        let _ = ready_tx.send(());
                    }
                }
            })?;
        child
            .stdin
            .as_mut()
            .ok_or_else(|| io::Error::other("missing backend stdin"))?
            .write_all(b"start\n")?;
        let deadline = Instant::now() + Duration::from_secs(12);
        match ready_rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(()) => {}
            Err(RecvTimeoutError::Timeout) => {
                return Err(io::Error::other("Write backend readiness timed out").into())
            }
            Err(RecvTimeoutError::Disconnected) => {
                return Err(io::Error::other(
                    "Write backend exited before binding its loopback port",
                )
                .into())
            }
        }
        while Instant::now() < deadline {
            if child.try_wait()?.is_some() {
                return Err(io::Error::other("Write backend exited during startup").into());
            }
            if healthy(address).unwrap_or(false) {
                return Ok(backend);
            }
            thread::sleep(Duration::from_millis(60));
        }
        Err(io::Error::other("Write backend health check timed out").into())
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn stop(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        // Closing stdin asks server.js to abort requests and shut down normally.
        drop(child.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(_)) | Err(_) => break,
                Ok(None) => thread::sleep(Duration::from_millis(25)),
            }
        }
        #[cfg(windows)]
        self.job.terminate();
        #[cfg(unix)]
        unsafe {
            // Descendants still in the backend's process group cannot outlive the shell.
            let _ = libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL);
        }
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl Drop for Backend {
    fn drop(&mut self) {
        self.stop();
    }
}

fn backend_paths(
    app: &tauri::AppHandle,
) -> Result<(PathBuf, PathBuf, PathBuf, bool), Box<dyn Error>> {
    let bundled = app.path().resource_dir()?.join("backend");
    if bundled.join("server.js").is_file() {
        let node = node_binary(&bundled);
        let launcher = bundled.join("desktop-launcher.mjs");
        if !node.is_file() || !launcher.is_file() {
            return Err(io::Error::other("packaged Write runtime is incomplete").into());
        }
        return Ok((bundled, launcher, node, false));
    }
    if cfg!(debug_assertions) {
        let shell = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .ok_or_else(|| io::Error::other("missing desktop source"))?;
        let root = shell.join("../..").canonicalize()?;
        let launcher = shell.join("desktop-launcher.mjs");
        let bundled_node = node_binary(&shell.join("bundle"));
        let node = if bundled_node.is_file() {
            bundled_node
        } else {
            PathBuf::from(if cfg!(windows) { "node.exe" } else { "node" })
        };
        return Ok((root, launcher, node, true));
    }
    Err(io::Error::other("missing packaged Write backend resources").into())
}

fn node_binary(root: &Path) -> PathBuf {
    root.join(if cfg!(windows) {
        "runtime/node.exe"
    } else {
        "runtime/bin/node"
    })
}

fn node_path(path: &Path) -> &Path {
    // Node's entry point resolver misinterprets ordinary DOS paths wrapped in Rust's verbatim prefix.
    #[cfg(windows)]
    return dunce::simplified(path);
    #[cfg(not(windows))]
    return path;
}

fn healthy(address: SocketAddr) -> io::Result<bool> {
    let timeout = Some(Duration::from_millis(400));
    let mut stream = TcpStream::connect_timeout(&address, timeout.unwrap())?;
    stream.set_read_timeout(timeout)?;
    stream.set_write_timeout(timeout)?;
    write!(
        stream,
        "GET /api/health HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\n\r\n"
    )?;
    let mut response = String::new();
    stream.take(8192).read_to_string(&mut response)?;
    Ok(response
        .split_once("\r\n\r\n")
        .is_some_and(|(headers, body)| {
            headers.starts_with("HTTP/1.1 200 ") && body.contains("\"status\":\"ok\"")
        }))
}

#[cfg(windows)]
mod windows_job {
    use std::io;
    use std::mem::{size_of, zeroed};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::process::Child;

    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct Job(OwnedHandle);

    impl Job {
        pub fn new() -> io::Result<Self> {
            unsafe {
                let raw = CreateJobObjectW(std::ptr::null(), std::ptr::null());
                if raw.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let job = Self(OwnedHandle::from_raw_handle(raw));
                let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    job.0.as_raw_handle(),
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) == 0
                {
                    return Err(io::Error::last_os_error());
                }
                Ok(job)
            }
        }

        pub fn attach(&self, child: &Child) -> io::Result<()> {
            if unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) }
                == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        pub fn terminate(&self) {
            unsafe {
                let _ = TerminateJobObject(self.0.as_raw_handle(), 1);
            }
        }
    }
}
