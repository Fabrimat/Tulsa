use std::{io, path::Path, process::Stdio, sync::Arc, time::Duration};

use axum::{
    Json,
    body::Body,
    extract::Request,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use http_body_util::BodyExt;
use hyper_util::rt::TokioIo;
use serde_json::json;
use tokio::{
    net::UnixStream,
    process::{Child, ChildStdin, Command},
    sync::{OwnedSemaphorePermit, Semaphore},
};

use crate::State;

const WORKER: &str = "dist/server-worker/http.js";

fn command(state: &State) -> Command {
    let mut command = Command::new(&state.node);
    command
        .arg("--max-old-space-size=96")
        .arg(WORKER)
        .env("TULSA_DATA_DIR", &state.data_dir)
        // The worker listens on no address; a multi-address TULSA_BIND is not Node syntax.
        .env_remove("TULSA_BIND")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command
}

pub(crate) async fn initialize(state: &State) -> io::Result<()> {
    let mut child = command(state).arg("--initialize").spawn()?;
    let status = tokio::time::timeout(Duration::from_secs(30), child.wait())
        .await
        .map_err(|_| io::Error::other("database initialization timed out"))??;
    if !status.success() {
        return Err(io::Error::other("database initialization failed"));
    }
    Ok(())
}

pub(crate) async fn write_note(state: &State, meeting: &str) {
    let Ok(_permit) = state.jobs.acquire().await else {
        return;
    };
    let Ok(mut child) = command(state).args(["--write-note", meeting]).spawn() else {
        return;
    };
    if tokio::time::timeout(Duration::from_secs(30), child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
    }
}

pub(crate) async fn proxy(state: &State, request: Request<Body>) -> Response {
    forward(state, request, &state.jobs).await
}

pub(crate) async fn proxy_privacy(state: &State, request: Request<Body>) -> Response {
    forward(state, request, &state.privacy_jobs).await
}

async fn forward(state: &State, mut request: Request<Body>, slots: &Arc<Semaphore>) -> Response {
    strip_hop_headers(request.headers_mut());
    request
        .headers_mut()
        .insert("host", "localhost".parse().unwrap());
    match run(state, request, slots).await {
        Ok(response) => response,
        Err(_) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({ "error": "Internal processing failed" })),
        )
            .into_response(),
    }
}

struct Lease {
    permit: Option<OwnedSemaphorePermit>,
    directory: Option<tempfile::TempDir>,
    child: Option<Child>,
    control: Option<ChildStdin>,
    connection: Option<tokio::task::JoinHandle<()>>,
}

impl Drop for Lease {
    fn drop(&mut self) {
        let connection = self.connection.take();
        if let Some(connection) = &connection {
            connection.abort();
        }
        let mut child = self.child.take().unwrap();
        let permit = self.permit.take();
        let directory = self.directory.take();
        let control = self.control.take();
        tokio::spawn(async move {
            if let Some(connection) = connection {
                let _ = connection.await;
            }
            // EOF asks Node to close its listener, drain the canceled HTTP request
            // and finish cleanup before the next job can begin.
            drop(control);
            if tokio::time::timeout(Duration::from_secs(60), child.wait())
                .await
                .is_err()
            {
                let _ = child.kill().await;
            }
            drop(directory);
            drop(permit);
        });
    }
}

async fn run(
    state: &State,
    request: Request<Body>,
    slots: &Arc<Semaphore>,
) -> io::Result<Response> {
    let permit = Arc::clone(slots)
        .acquire_owned()
        .await
        .map_err(|_| io::Error::other("server shutting down"))?;
    let directory = tempfile::Builder::new().prefix("tulsa-job-").tempdir()?;
    let socket = directory.path().join("http.sock");
    let mut child = command(state).arg(&socket).spawn()?;
    let mut lease = Lease {
        permit: Some(permit),
        directory: Some(directory),
        control: child.stdin.take(),
        child: Some(child),
        connection: None,
    };
    let stream = connect(&socket, lease.child.as_mut().unwrap()).await?;
    let (mut client, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(io::Error::other)?;
    lease.connection = Some(tokio::spawn(async move {
        let _ = connection.await;
    }));
    let response = client
        .send_request(request)
        .await
        .map_err(io::Error::other)?;
    let (mut parts, incoming) = response.into_parts();
    strip_hop_headers(&mut parts.headers);
    let stream =
        futures_util::stream::unfold((incoming, lease), |(mut incoming, lease)| async move {
            while let Some(frame) = incoming.frame().await {
                match frame {
                    Ok(frame) => {
                        if let Ok(data) = frame.into_data() {
                            return Some((Ok(data), (incoming, lease)));
                        }
                    }
                    Err(error) => return Some((Err(error), (incoming, lease))),
                }
            }
            None
        });
    Ok(Response::from_parts(parts, Body::from_stream(stream)))
}

async fn connect(socket: &Path, child: &mut Child) -> io::Result<UnixStream> {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match UnixStream::connect(socket).await {
                Ok(stream) => return Ok(stream),
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                    ) =>
                {
                    if child.try_wait()?.is_some() {
                        return Err(io::Error::other("worker stopped during startup"));
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                Err(error) => return Err(error),
            }
        }
    })
    .await
    .map_err(|_| io::Error::other("worker startup timed out"))?
}

fn strip_hop_headers(headers: &mut HeaderMap) {
    let nominated: Vec<_> = headers
        .get_all("connection")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|value| value.trim().parse::<axum::http::HeaderName>().ok())
        .collect();
    for name in nominated {
        headers.remove(name);
    }
    for name in [
        "connection",
        "keep-alive",
        "proxy-connection",
        "proxy-authenticate",
        "proxy-authorization",
        "upgrade",
        "te",
        "trailer",
        "transfer-encoding",
        "expect",
    ] {
        headers.remove(name);
    }
}
