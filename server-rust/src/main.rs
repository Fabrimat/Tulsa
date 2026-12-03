mod api;
mod auth;
mod jobs;
mod live;
mod mcp;
mod store;

use std::{
    env,
    error::Error,
    ffi::OsString,
    fs::{self, File, OpenOptions},
    io,
    net::{IpAddr, SocketAddr},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use axum::{
    Json, Router,
    routing::{any, get},
};
use serde_json::{Value, json};
use tokio::{net::TcpListener, process::Command, sync::Semaphore};

use crate::auth::Auth;

#[derive(Clone)]
pub(crate) struct State {
    auth: Auth,
    approvals: tokio_util::task::TaskTracker,
    data_dir: PathBuf,
    jobs: Arc<Semaphore>,
    privacy_jobs: Arc<Semaphore>,
    live: live::Rooms,
    live_limit: usize,
    node: OsString,
}

fn home() -> io::Result<PathBuf> {
    env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| io::Error::other("HOME is required"))
}

fn data_dir() -> io::Result<PathBuf> {
    if let Some(value) = env::var_os("TULSA_DATA_DIR") {
        let path = PathBuf::from(value);
        return if let Ok(rest) = path.strip_prefix("~") {
            Ok(home()?.join(rest))
        } else {
            Ok(path)
        };
    }
    Ok(home()?.join(".local/share/tulsa"))
}

fn limit(key: &str, default: usize) -> io::Result<usize> {
    env::var(key).ok().map_or(Ok(default), |value| {
        value
            .parse::<usize>()
            .map_err(|_| io::Error::other(format!("{key} must be a nonnegative integer")))
    })
}

fn tailnet_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [first, second, ..] = ip.octets();
            first == 100 && (64..=127).contains(&second)
        }
        IpAddr::V6(ip) => ip.segments()[..3] == [0xfd7a, 0x115c, 0xa1e0],
    }
}

async fn bind_address() -> io::Result<SocketAddr> {
    if let Ok(value) = env::var("TULSA_BIND") {
        let (host, port) = value
            .rsplit_once(':')
            .ok_or_else(|| io::Error::other("TULSA_BIND must be host:port"))?;
        let port = port
            .parse::<u16>()
            .ok()
            .filter(|port| *port > 0)
            .ok_or_else(|| io::Error::other("TULSA_BIND has an invalid port"))?;
        let ip = if host == "localhost" {
            IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)
        } else {
            host.trim_start_matches('[')
                .trim_end_matches(']')
                .parse()
                .map_err(|_| io::Error::other("TULSA_BIND must be loopback or a Tailscale IP"))?
        };
        if !ip.is_loopback() && !tailnet_ip(ip) {
            return Err(io::Error::other(
                "TULSA_BIND must be loopback or a Tailscale IP",
            ));
        }
        return Ok(SocketAddr::new(ip, port));
    }
    let mut command = Command::new("tailscale");
    command.args(["ip", "-4"]).kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(5), command.output())
        .await
        .map_err(|_| io::Error::other("Tailscale address lookup timed out"))??;
    let ip = String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<std::net::Ipv4Addr>()
        .ok();
    match ip {
        Some(ip) if output.status.success() && tailnet_ip(ip.into()) => {
            Ok(SocketAddr::new(ip.into(), 8787))
        }
        _ => Err(io::Error::other("No Tailscale IPv4 address found")),
    }
}

fn lock_database(directory: &std::path::Path) -> io::Result<File> {
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(directory)?;
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .mode(0o600)
        .write(true)
        .open(directory.join("rust-server.lock"))?;
    file.try_lock()
        .map_err(|_| io::Error::other("Another Rust Tulsa server is using this data directory"))?;
    Ok(file)
}

async fn health() -> Json<Value> {
    let status = tokio::fs::read_to_string("/proc/self/status")
        .await
        .unwrap_or_default();
    let kib = status
        .lines()
        .find_map(|line| {
            line.strip_prefix("VmRSS:")
                .and_then(|value| value.split_whitespace().next())
        })
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or_default();
    Json(json!({ "ok": true, "rssBytes": kib * 1024 }))
}

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() {
    if let Err(error) = run().await {
        eprintln!("tulsa-server startup or listener failed: {error}");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), Box<dyn Error>> {
    let auth = Auth::load().map_err(io::Error::other)?;
    let address = bind_address().await?;
    let data_dir = data_dir()?;
    let _database_guard = lock_database(&data_dir)?;
    let state = State {
        auth,
        approvals: tokio_util::task::TaskTracker::new(),
        data_dir,
        jobs: Arc::new(Semaphore::new(1)),
        privacy_jobs: Arc::new(Semaphore::new(1)),
        live: live::Rooms::default(),
        live_limit: limit("TULSA_MAX_LIVE_SESSIONS", 1)?,
        node: env::var_os("TULSA_NODE").unwrap_or_else(|| "node".into()),
    };
    jobs::initialize(&state).await?;
    store::validate(&state.data_dir)?;
    let signal = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let listener = TcpListener::bind(address).await?;
    let app = Router::new()
        .route("/health", get(health))
        .route("/mcp", any(mcp::handle))
        .merge(live::router())
        .merge(api::router())
        .with_state(state.clone());
    eprintln!("tulsa-server listening on {address}");
    let live = state.live.clone();
    let (begin_shutdown, shutdown_started) = tokio::sync::oneshot::channel();
    let server = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown(signal, begin_shutdown));
    let live_shutdown = async move {
        if shutdown_started.await.is_ok() {
            live.close().await;
        }
    };
    let (result, ()) = tokio::join!(server, live_shutdown);
    result?;
    state.approvals.close();
    state.approvals.wait().await;
    let _job_drain = state.jobs.acquire().await?;
    let _privacy_drain = state.privacy_jobs.acquire().await?;
    Ok(())
}

async fn shutdown(
    mut signal: tokio::signal::unix::Signal,
    begin: tokio::sync::oneshot::Sender<()>,
) {
    tokio::select! {
        _ = signal.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
    let _ = begin.send(());
}
