use crate::{State, auth::AuthError, net};
use axum::{
    Router,
    extract::{
        ConnectInfo, State as AppState,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Deserializer};
use serde_json::json;
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::AsyncReadExt,
    net::UnixStream,
    process::{Child, Command},
    sync::{Semaphore, watch},
    time::timeout,
};
use tokio_tungstenite::{WebSocketStream, client_async, tungstenite::Message as Private};
use uuid::Uuid;

const MAX_MESSAGE: usize = 1024 * 1024 + 1;
const IO_TIMEOUT: Duration = Duration::from_secs(5);
type Failure = (u16, &'static str);
const UNAVAILABLE: Failure = (4005, "live worker unavailable");
const NO_ROOM: Failure = (4004, "no active room");

#[derive(Clone, Default)]
pub(crate) struct Rooms {
    registry: Arc<Registry>,
}

#[derive(Default)]
struct Registry {
    meetings: Mutex<HashMap<String, Admission>>,
    pending: Mutex<HashMap<IpAddr, usize>>,
    shutdown: watch::Sender<bool>,
    changes: watch::Sender<()>,
}

enum Admission {
    Deleting,
    Recording(Option<Endpoint>),
}

#[derive(Clone)]
struct Endpoint {
    path: PathBuf,
    token: String,
    observers: Arc<Semaphore>,
}

// RAII also releases reservations on a failed upgrade or failed worker startup.
struct Pending(Rooms, IpAddr);
impl Drop for Pending {
    fn drop(&mut self) {
        let mut pending = self.0.registry.pending.lock().unwrap();
        if let Some(n) = pending.get_mut(&self.1) {
            *n -= 1;
            if *n == 0 {
                pending.remove(&self.1);
            }
        }
    }
}

struct Reservation(Rooms, String);
impl Drop for Reservation {
    fn drop(&mut self) {
        self.0.registry.meetings.lock().unwrap().remove(&self.1);
        self.0.registry.changes.send_replace(());
    }
}

impl Rooms {
    pub(crate) async fn reserve_delete(&self, id: &str) -> Option<impl Send + Drop + use<>> {
        let mut meetings = self.registry.meetings.lock().unwrap();
        if meetings.contains_key(id) {
            return None;
        }
        meetings.insert(id.to_owned(), Admission::Deleting);
        Some(Reservation(self.clone(), id.to_owned()))
    }

    pub(crate) async fn close(&self) {
        let mut changes = self.registry.changes.subscribe();
        self.registry.shutdown.send_replace(true);
        while !self.registry.meetings.lock().unwrap().is_empty() {
            if changes.changed().await.is_err() {
                break;
            }
        }
    }

    fn reserve(&self, id: &str, limit: usize) -> Result<Reservation, Failure> {
        let mut meetings = self.registry.meetings.lock().unwrap();
        if *self.registry.shutdown.borrow() {
            return Err((1001, "server shutting down"));
        }
        if meetings.contains_key(id) {
            return Err((4009, "a live session is already running for this meeting"));
        }
        if limit != 0
            && meetings
                .values()
                .filter(|v| matches!(v, Admission::Recording(_)))
                .count()
                >= limit
        {
            return Err((4029, "too many live sessions"));
        }
        meetings.insert(id.to_owned(), Admission::Recording(None));
        Ok(Reservation(self.clone(), id.to_owned()))
    }
}

pub(crate) fn router() -> Router<State> {
    Router::new().route("/live", get(upgrade))
}

async fn upgrade(
    AppState(state): AppState<State>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    uri: Uri,
    ws: WebSocketUpgrade,
) -> Response {
    // Native clients send no Origin. A browser is admitted only from an allowlisted origin,
    // checked before it can take a pending slot.
    if uri.query().is_some() || !net::origin_allowed(&headers, &state.app_origins) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let ip = state.client_ip(peer, &headers);
    if state.auth.blocked(ip) {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    {
        let mut pending = state.live.registry.pending.lock().unwrap();
        let n = pending.entry(ip).or_default();
        if *n >= 10 {
            return StatusCode::TOO_MANY_REQUESTS.into_response();
        }
        *n += 1;
    }
    let pending = Pending(state.live.clone(), ip);
    ws.max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| handle(socket, state, pending))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hello {
    #[serde(flatten)]
    role: LiveRole,
    token: String,
    meeting_id: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum LiveRole {
    Hello {
        #[serde(default, deserialize_with = "present_layout")]
        layout: LiveLayout,
        #[serde(rename = "roomRoster", default, deserialize_with = "present_bool")]
        room_roster: Option<bool>,
    },
    Observe,
}

#[derive(Clone, Copy, Default)]
enum LiveLayout {
    #[default]
    MicSystem,
    Room,
}

impl LiveLayout {
    fn as_str(self) -> &'static str {
        match self {
            Self::MicSystem => "mic-system",
            Self::Room => "room",
        }
    }
}

fn present_layout<'de, D: Deserializer<'de>>(deserializer: D) -> Result<LiveLayout, D::Error> {
    match String::deserialize(deserializer)?.as_str() {
        "mic-system" => Ok(LiveLayout::MicSystem),
        "room" => Ok(LiveLayout::Room),
        _ => Err(serde::de::Error::custom("invalid live layout")),
    }
}

fn present_bool<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<bool>, D::Error> {
    bool::deserialize(deserializer).map(Some)
}

impl Hello {
    fn worker_message(&self, token: &str) -> serde_json::Value {
        match self.role {
            LiveRole::Hello {
                layout,
                room_roster,
            } => {
                let mut message = json!({
                    "type": "hello", "token": token, "meetingId": self.meeting_id,
                    "layout": layout.as_str()
                });
                if let Some(value) = room_roster {
                    message["roomRoster"] = json!(value);
                }
                message
            }
            LiveRole::Observe => {
                json!({"type": "observe", "token": token, "meetingId": self.meeting_id})
            }
        }
    }
}

async fn first(ws: &mut WebSocket) -> Result<Hello, Failure> {
    loop {
        match ws.recv().await {
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Text(text))) if text.len() <= 4096 => {
                let hello: Hello =
                    serde_json::from_str(&text).map_err(|_| (4001, "invalid hello"))?;
                if (16..=512).contains(&hello.token.encode_utf16().count())
                    && hello.meeting_id.len() == 36
                    && Uuid::parse_str(&hello.meeting_id).is_ok()
                {
                    return Ok(hello);
                }
                return Err((4001, "invalid hello"));
            }
            _ => return Err((4001, "hello expected")),
        }
    }
}

async fn handle(mut ws: WebSocket, state: State, pending: Pending) {
    let hello = timeout(IO_TIMEOUT, first(&mut ws))
        .await
        .unwrap_or(Err((4001, "hello expected")))
        .and_then(|h| {
            state
                .auth
                .authorize_live(pending.1, &h.token)
                .map_err(|error| match error {
                    AuthError::Blocked => (4029, "too many failed attempts"),
                    AuthError::Unauthorized => (4003, "unauthorized"),
                })?;
            Ok(h)
        });
    drop(pending);
    let result = match hello {
        Ok(h) => match h.role {
            LiveRole::Observe => observe(&mut ws, &state.live, &h).await,
            LiveRole::Hello { layout, .. } => record(&mut ws, &state, &h, layout).await,
        },
        Err(e) => Err(e),
    };
    let close = match result {
        Ok(frame) => frame,
        Err((code, message)) => {
            let _ = timeout(
                IO_TIMEOUT,
                ws.send(Message::Text(
                    json!({"type":"error","message":message}).to_string().into(),
                )),
            )
            .await;
            Some(CloseFrame {
                code,
                reason: message.into(),
            })
        }
    };
    let _ = timeout(IO_TIMEOUT, ws.send(Message::Close(close))).await;
}

type WorkerSocket = WebSocketStream<UnixStream>;
async fn connect(endpoint: &Endpoint, h: &Hello) -> Result<WorkerSocket, Failure> {
    timeout(IO_TIMEOUT, async {
        let stream = UnixStream::connect(&endpoint.path)
            .await
            .map_err(|_| UNAVAILABLE)?;
        let (mut socket, _) = client_async("ws://localhost/live", stream)
            .await
            .map_err(|_| UNAVAILABLE)?;
        let msg = h.worker_message(&endpoint.token);
        socket
            .send(Private::Text(msg.to_string().into()))
            .await
            .map_err(|_| UNAVAILABLE)?;
        Ok(socket)
    })
    .await
    .unwrap_or(Err(UNAVAILABLE))
}

async fn observe(
    ws: &mut WebSocket,
    rooms: &Rooms,
    h: &Hello,
) -> Result<Option<CloseFrame>, Failure> {
    let endpoint = rooms
        .registry
        .meetings
        .lock()
        .unwrap()
        .get(&h.meeting_id)
        .and_then(|v| match v {
            Admission::Recording(endpoint) => endpoint.clone(),
            Admission::Deleting => None,
        })
        .ok_or(NO_ROOM)?;
    let _slot = endpoint
        .observers
        .try_acquire()
        .map_err(|_| (4029, "too many room observers"))?;
    // The provider computes a fresh snapshot from current notices and opt-outs, then streams
    // only subsequent events on this same connection. No biometric name cache in Rust.
    let mut source = connect(&endpoint, h).await?;
    loop {
        tokio::select! {
            incoming = ws.recv() => match incoming {
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => (),
                Some(Ok(Message::Text(_) | Message::Binary(_))) => return Ok(Some(CloseFrame{code:4001,reason:"observer is read-only".into()})),
                _ => return Ok(None),
            },
            event = source.next() => match event {
                Some(Ok(Private::Text(text))) => send_event(ws, text.as_str()).await?,
                Some(Ok(Private::Close(frame))) => return Ok(close_frame(frame)),
                Some(Ok(Private::Ping(_) | Private::Pong(_))) => (),
                _ => return Err(UNAVAILABLE),
            }
        }
    }
}

fn close_frame(
    frame: Option<tokio_tungstenite::tungstenite::protocol::CloseFrame>,
) -> Option<CloseFrame> {
    frame.map(|f| CloseFrame {
        code: f.code.into(),
        reason: f.reason.as_str().to_owned().into(),
    })
}

async fn send_event(ws: &mut WebSocket, text: &str) -> Result<(), Failure> {
    timeout(IO_TIMEOUT, ws.send(Message::Text(text.to_owned().into())))
        .await
        .map_err(|_| UNAVAILABLE)?
        .map_err(|_| UNAVAILABLE)
}

async fn record(
    ws: &mut WebSocket,
    state: &State,
    h: &Hello,
    layout: LiveLayout,
) -> Result<Option<CloseFrame>, Failure> {
    let mut shutdown = state.live.registry.shutdown.subscribe();
    let _room = state.live.reserve(&h.meeting_id, state.live_limit)?;
    let dir = tempfile::Builder::new()
        .prefix("tulsa-live-")
        .permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700))
        .tempdir()
        .map_err(|_| UNAVAILABLE)?;
    let path = dir.path().join("live.sock");
    let mut child = Command::new(&state.node)
        .arg("--max-old-space-size=96")
        .arg("dist/server-worker/live.js")
        .arg(&path)
        .arg(&h.meeting_id)
        .arg(layout.as_str())
        .env("TULSA_DATA_DIR", &state.data_dir)
        .env_remove("TULSA_BIND")
        .env_remove("TULSA_API_TOKEN")
        .env_remove("TULSA_LIVE_TOKEN")
        .env_remove("TULSA_MCP_TOKEN")
        .env_remove("TULSA_ADMIN_TOKEN")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| UNAVAILABLE)?;
    let result = async {
        let token = timeout(Duration::from_secs(15), worker_ready(&mut child))
            .await
            .map_err(|_| UNAVAILABLE)??;
        let endpoint = Endpoint {
            path,
            token,
            observers: Arc::new(Semaphore::new(8)),
        };
        let mut worker = connect(&endpoint, h).await?;
        state
            .live
            .registry
            .meetings
            .lock()
            .unwrap()
            .insert(h.meeting_id.clone(), Admission::Recording(Some(endpoint)));
        let result = relay(ws, &mut worker, &mut shutdown).await;
        // A private close is ordered behind the final media frame. Let the receiver
        // acknowledge it before EOF on the separate process-lifetime pipe.
        let _ = timeout(IO_TIMEOUT, async {
            if worker.close(None).await.is_ok() {
                while let Some(Ok(message)) = worker.next().await {
                    if message.is_close() {
                        break;
                    }
                }
            }
        })
        .await;
        result
    }
    .await;
    // EOF on the parent lease requests finalization, including buffered STT and WAV writes.
    // Hold the room until the process exits, so reconnect and deletion see durable results.
    drop(child.stdin.take());
    match timeout(Duration::from_secs(120), child.wait()).await {
        Ok(Ok(status)) if status.success() => result,
        Ok(Ok(_)) => Err(UNAVAILABLE),
        _ => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            Err(UNAVAILABLE)
        }
    }
}

async fn relay(
    ws: &mut WebSocket,
    worker: &mut WorkerSocket,
    shutdown: &mut watch::Receiver<bool>,
) -> Result<Option<CloseFrame>, Failure> {
    loop {
        tokio::select! {
            _ = shutdown.changed() => return Ok(Some(CloseFrame {
                code: 1001, reason: "server shutting down".into(),
            })),
            incoming = ws.recv() => {
                let message = match incoming {
                    Some(Ok(Message::Text(text))) => Private::Text(text.as_str().to_owned().into()),
                    Some(Ok(Message::Binary(bytes))) => Private::Binary(bytes),
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                    _ => return Ok(None),
                };
                timeout(IO_TIMEOUT, worker.send(message)).await
                    .map_err(|_| UNAVAILABLE)?.map_err(|_| UNAVAILABLE)?;
            }
            event = worker.next() => match event {
                Some(Ok(Private::Text(text))) => send_event(ws, text.as_str()).await?,
                Some(Ok(Private::Close(frame))) => {
                    let _ = timeout(IO_TIMEOUT, worker.flush()).await;
                    return Ok(close_frame(frame));
                }
                Some(Ok(Private::Ping(_) | Private::Pong(_))) => (),
                _ => return Err(UNAVAILABLE),
            }
        }
    }
}

async fn worker_ready(child: &mut Child) -> Result<String, Failure> {
    let mut stdout = child.stdout.take().ok_or(UNAVAILABLE)?;
    match stdout.read_u8().await.map_err(|_| UNAVAILABLE)? {
        b'F' => Err((4005, "reconnect with the same audio mode and format")),
        b'R' => {
            let mut key = [0; 64];
            stdout.read_exact(&mut key).await.map_err(|_| UNAVAILABLE)?;
            String::from_utf8(key.to_vec()).map_err(|_| UNAVAILABLE)
        }
        _ => Err(UNAVAILABLE),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layout_is_validated_only_for_recorders() {
        let mut message = json!({
            "type": "hello", "token": "public-token-value", "meetingId": Uuid::new_v4()
        });
        let hello: Hello = serde_json::from_value(message.clone()).unwrap();
        assert_eq!(hello.worker_message("worker-token")["layout"], "mic-system");
        for layout in ["mic-system", "room"] {
            message["layout"] = json!(layout);
            let hello: Hello = serde_json::from_value(message.clone()).unwrap();
            assert_eq!(hello.worker_message("worker-token")["layout"], layout);
        }

        for invalid in [
            json!(null),
            json!("mixed"),
            json!(42),
            json!({"room": null}),
        ] {
            message["layout"] = invalid;
            message["type"] = json!("hello");
            assert!(serde_json::from_value::<Hello>(message.clone()).is_err());
            message["type"] = json!("observe");
            let hello: Hello = serde_json::from_value(message.clone()).unwrap();
            assert!(hello.worker_message("worker-token").get("layout").is_none());
        }
    }

    #[test]
    fn forwards_only_valid_recorder_roster_flags() {
        let mut message = json!({
            "type": "hello", "token": "public-token-value",
            "meetingId": Uuid::new_v4(), "layout": "room"
        });
        let hello: Hello = serde_json::from_value(message.clone()).unwrap();
        assert!(
            hello
                .worker_message("worker-token")
                .get("roomRoster")
                .is_none()
        );
        for flag in [true, false] {
            message["roomRoster"] = json!(flag);
            let hello: Hello = serde_json::from_value(message.clone()).unwrap();
            let forwarded = hello.worker_message("worker-token");
            assert_eq!(forwarded["roomRoster"], flag);
            assert_eq!(forwarded["token"], "worker-token");
            assert_eq!(forwarded["layout"], "room");
        }
        for invalid in [json!("true"), json!(null)] {
            message["roomRoster"] = invalid;
            assert!(serde_json::from_value::<Hello>(message.clone()).is_err());
        }
        message["type"] = json!("observe");
        let hello: Hello = serde_json::from_value(message).unwrap();
        assert_eq!(hello.worker_message("worker-token")["type"], "observe");
        assert!(
            hello
                .worker_message("worker-token")
                .get("roomRoster")
                .is_none()
        );
    }

    #[tokio::test]
    async fn recording_and_deletion_exclude_each_other_until_drained() {
        let rooms = Rooms::default();
        let deletion = rooms.reserve_delete("first").await.unwrap();
        assert!(rooms.reserve("first", 1).is_err());
        assert!(rooms.reserve_delete("first").await.is_none());

        // An unrelated deletion does not consume the recorder limit.
        let recording = rooms.reserve("second", 1).unwrap();
        assert!(rooms.reserve_delete("second").await.is_none());
        drop(deletion);
        assert!(rooms.reserve("first", 1).is_err());
        drop(recording);
        assert!(rooms.reserve_delete("second").await.is_some());
        rooms.close().await;
        assert!(rooms.reserve("first", 1).is_err());
    }
}
