mod api;
mod auth;
mod jobs;
mod live;
mod mcp;
mod net;
mod store;
mod web;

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
    /// Serialized browser origins allowed to open `/live` (`TULSA_APP_ORIGINS`).
    app_origins: Arc<[String]>,
    /// `TULSA_TRUST_PROXY=1`: honour `X-Forwarded-For` from a loopback peer.
    trust_proxy: bool,
    web: web::Shared,
}

impl State {
    pub(crate) fn client_ip(&self, peer: SocketAddr, headers: &axum::http::HeaderMap) -> IpAddr {
        net::client_ip(peer, headers, self.trust_proxy)
    }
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

async fn bind_addresses() -> io::Result<Vec<SocketAddr>> {
    if let Ok(value) = env::var("TULSA_BIND") {
        return net::parse_binds(&value).map_err(io::Error::other);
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
        Some(ip) if output.status.success() && net::tailnet_ip(ip.into()) => {
            Ok(vec![SocketAddr::new(ip.into(), 8787)])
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

fn app(state: State) -> Router {
    // Explicit routes win over api::router()'s fallback, so /app never reaches Auth.
    Router::new()
        .route("/health", get(health))
        .route("/mcp", any(mcp::handle))
        .merge(web::router())
        .merge(live::router())
        .merge(api::router())
        .with_state(state)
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
    let addresses = bind_addresses().await?;
    let app_origins = net::parse_origins(&env::var("TULSA_APP_ORIGINS").unwrap_or_default())
        .map_err(io::Error::other)?;
    let trust_proxy = net::trust_proxy(env::var("TULSA_TRUST_PROXY").ok().as_deref())
        .map_err(io::Error::other)?;
    let web_dir = env::var_os("TULSA_WEB_DIR")
        .filter(|dir| !dir.is_empty())
        .map_or_else(|| PathBuf::from("web/dist"), PathBuf::from);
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
        web: Arc::new(web::WebApp::load(&web_dir, &app_origins)),
        app_origins: app_origins.into(),
        trust_proxy,
    };
    jobs::initialize(&state).await?;
    store::validate(&state.data_dir)?;
    let signal = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    // Bind every address before serving any, so a bad address fails startup cleanly.
    let mut listeners = Vec::with_capacity(addresses.len());
    for address in &addresses {
        listeners.push(TcpListener::bind(address).await?);
    }
    let app = app(state.clone());
    let listed = addresses
        .iter()
        .map(ToString::to_string)
        .collect::<Vec<_>>()
        .join(", ");
    eprintln!("tulsa-server listening on {listed}");
    let live = state.live.clone();
    let (begin_shutdown, shutdown_started) = tokio::sync::watch::channel(false);
    let begin_shutdown_on_exit = begin_shutdown.clone();
    let servers = listeners.into_iter().map(|listener| {
        let mut stopping = shutdown_started.clone();
        let server = axum::serve(
            listener,
            app.clone()
                .into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = stopping.wait_for(|stop| *stop).await;
        });
        async move { server.await }
    });
    let mut stopping = shutdown_started.clone();
    let live_shutdown = async move {
        if stopping.wait_for(|stop| *stop).await.is_ok() {
            live.close().await;
        }
    };
    let mut stopped = shutdown_started.clone();
    let trigger = async move {
        tokio::select! {
            () = shutdown(signal, begin_shutdown.clone()) => {}
            _ = stopped.wait_for(|stop| *stop) => {}
        }
    };
    // A failed listener ends the process: begin a graceful shutdown of the others.
    let serving = async {
        let result = futures_util::future::try_join_all(servers).await;
        begin_shutdown_on_exit.send_replace(true);
        result
    };
    let (result, (), ()) = tokio::join!(serving, live_shutdown, trigger);
    result?;
    state.approvals.close();
    state.approvals.wait().await;
    let _job_drain = state.jobs.acquire().await?;
    let _privacy_drain = state.privacy_jobs.acquire().await?;
    Ok(())
}

async fn shutdown(
    mut signal: tokio::signal::unix::Signal,
    begin: tokio::sync::watch::Sender<bool>,
) {
    tokio::select! {
        _ = signal.recv() => {}
        _ = tokio::signal::ctrl_c() => {}
    }
    begin.send_replace(true);
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::{Body, Bytes},
        http::{Request, Response, StatusCode},
    };
    use http_body_util::BodyExt;
    use hyper_util::rt::TokioIo;

    async fn serve(web_dir: &std::path::Path) -> (State, SocketAddr) {
        let origins = net::parse_origins("https://tulsa-host.example-tailnet.ts.net").unwrap();
        let state = State {
            auth: Auth::from_tokens([
                "synthetic-api-token-0123456789abcdef",
                "synthetic-mcp-token-0123456789abcdef",
                "synthetic-admin-token-0123456789abcdef",
                "synthetic-live-token-0123456789abcdef",
            ]),
            approvals: tokio_util::task::TaskTracker::new(),
            data_dir: web_dir.join("data"),
            jobs: Arc::new(Semaphore::new(1)),
            privacy_jobs: Arc::new(Semaphore::new(1)),
            live: live::Rooms::default(),
            live_limit: 1,
            node: "node".into(),
            web: Arc::new(web::WebApp::load(web_dir, &origins)),
            app_origins: origins.into(),
            trust_proxy: false,
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let router = app(state.clone());
        tokio::spawn(async move {
            axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
        });
        (state, address)
    }

    async fn send(
        address: SocketAddr,
        method: &str,
        path: &str,
        token: Option<&str>,
    ) -> Response<Bytes> {
        let stream = tokio::net::TcpStream::connect(address).await.unwrap();
        let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .unwrap();
        tokio::spawn(connection);
        let mut request = Request::builder()
            .method(method)
            .uri(path)
            .header("host", "127.0.0.1");
        if let Some(token) = token {
            request = request.header("authorization", format!("Bearer {token}"));
        }
        let response = sender
            .send_request(request.body(Body::empty()).unwrap())
            .await
            .unwrap();
        let (parts, body) = response.into_parts();
        Response::from_parts(parts, body.collect().await.unwrap().to_bytes())
    }

    fn assert_secure(response: &Response<Bytes>) {
        let headers = response.headers();
        for name in [
            "content-security-policy",
            "x-content-type-options",
            "referrer-policy",
            "x-frame-options",
            "cross-origin-opener-policy",
            "cross-origin-resource-policy",
            "permissions-policy",
            "cache-control",
        ] {
            assert!(headers.contains_key(name), "{name}");
        }
        assert!(
            headers["content-security-policy"]
                .to_str()
                .unwrap()
                .contains("connect-src 'self' wss://tulsa-host.example-tailnet.ts.net;")
        );
        assert!(
            !headers
                .keys()
                .any(|k| k.as_str().starts_with("access-control-"))
        );
    }

    #[tokio::test]
    async fn app_routes_are_served_without_touching_auth() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("index.html"),
            "<!doctype html><title>Synthetic</title>",
        )
        .unwrap();
        fs::write(dir.path().join("app.js"), "export {}").unwrap();
        let (state, address) = serve(dir.path()).await;
        let loopback: IpAddr = "127.0.0.1".parse().unwrap();

        let redirect = send(address, "GET", "/app", None).await;
        assert_eq!(redirect.status(), StatusCode::PERMANENT_REDIRECT);
        assert_eq!(redirect.headers()["location"], "/app/");
        assert_secure(&redirect);

        let index = send(address, "GET", "/app/", None).await;
        assert_eq!(index.status(), StatusCode::OK);
        assert_eq!(index.headers()["content-type"], "text/html; charset=utf-8");
        assert_eq!(
            index.body().as_ref(),
            b"<!doctype html><title>Synthetic</title>"
        );
        assert_secure(&index);

        let head = send(address, "HEAD", "/app/app.js", None).await;
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(
            head.headers()["content-type"],
            "text/javascript; charset=utf-8"
        );
        assert!(head.body().is_empty());

        let not_allowed = send(address, "POST", "/app/app.js", None).await;
        assert_eq!(not_allowed.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(not_allowed.headers()["allow"], "GET, HEAD");
        assert_secure(&not_allowed);

        // Many unknown names: plain 404s, none recorded as a failed login.
        for path in [
            "/app/missing.js",
            "/app/a/b",
            "/app/%2e%2e/x",
            "/app//app.js",
            "/app/.env",
        ] {
            for _ in 0..10 {
                let missing = send(address, "GET", path, None).await;
                assert_eq!(missing.status(), StatusCode::NOT_FOUND, "{path}");
                assert_eq!(
                    missing.headers()["content-type"],
                    "text/plain; charset=utf-8"
                );
                assert_secure(&missing);
            }
        }
        let wrong = axum::http::HeaderMap::from_iter([(
            axum::http::header::AUTHORIZATION,
            "Bearer wrong-synthetic-token".parse().unwrap(),
        )]);
        for _ in 0..19 {
            let _ = state.auth.authorize_http(loopback, &wrong);
        }
        assert!(!state.auth.blocked(loopback));

        // Blocked for the API now, the client app still loads.
        let _ = state.auth.authorize_http(loopback, &wrong);
        assert!(state.auth.blocked(loopback));
        assert_eq!(
            send(
                address,
                "GET",
                "/meetings",
                Some("synthetic-api-token-0123456789abcdef")
            )
            .await
            .status(),
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(
            send(address, "GET", "/app/", None).await.status(),
            StatusCode::OK
        );
        assert_eq!(
            send(address, "GET", "/app/missing.js", None).await.status(),
            StatusCode::NOT_FOUND
        );
    }
}
