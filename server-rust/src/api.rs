use std::{net::SocketAddr, path::PathBuf};

use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::{ConnectInfo, Query, State as AppState},
    http::{Method, Request, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    State,
    auth::{AuthError, Role},
    jobs, store,
};

pub(crate) fn router() -> Router<State> {
    Router::new().fallback(dispatch)
}

struct Error(StatusCode, String);

impl Error {
    fn new(status: StatusCode, message: &str) -> Self {
        Self(status, message.to_owned())
    }
    fn missing() -> Self {
        Self::new(StatusCode::NOT_FOUND, "Meeting not found")
    }
    fn internal() -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "Internal error")
    }
}

fn response(status: StatusCode, body: impl Serialize) -> Response {
    (
        status,
        [
            (header::CONTENT_TYPE, "application/json; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Json(body),
    )
        .into_response()
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        response(self.0, json!({"error": self.1}))
    }
}

async fn db<T: Send + 'static>(
    dir: PathBuf,
    work: impl FnOnce(&mut rusqlite::Connection) -> rusqlite::Result<T> + Send + 'static,
) -> Result<T, Error> {
    tokio::task::spawn_blocking(move || work(&mut store::connect(&dir)?))
        .await
        .map_err(|_| Error::internal())?
        .map_err(|_| Error::internal())
}

async fn dispatch(
    AppState(state): AppState<State>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request<Body>,
) -> Result<Response, Error> {
    let ip = state.client_ip(peer, request.headers());
    let role = match state.auth.authorize_http(ip, request.headers()) {
        Ok(Role::Mcp) | Err(AuthError::Unauthorized) => {
            return Err(Error::new(StatusCode::UNAUTHORIZED, "Unauthorized"));
        }
        Ok(role) => role,
        Err(AuthError::Blocked) => {
            return Err(Error::new(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many failed attempts, try again later",
            ));
        }
    };
    let path = request.uri().path();
    // Node's URL parser resolves dot segments and backslashes before routing.
    // Reject ambiguous targets so forwarded operations always see the same route.
    if path.contains(['\\', '#'])
        || path.starts_with("//")
        || path.split('/').any(|p| {
            let lower = p.to_ascii_lowercase();
            matches!(
                lower.as_str(),
                "." | ".." | "%2e" | ".%2e" | "%2e." | "%2e%2e"
            )
        })
    {
        return Err(Error::new(StatusCode::BAD_REQUEST, "Invalid request path"));
    }
    let parts: Vec<_> = path.split('/').filter(|p| !p.is_empty()).collect();
    match (request.method(), parts.as_slice()) {
        (&Method::GET, ["meetings"]) => list(&state, request.uri()).await,
        (&Method::POST, ["meetings"]) => create(&state, request).await,
        (&Method::PATCH, ["meetings", id, "settings"]) => {
            let id = id.to_string();
            require_meeting(&state, &id).await?;
            let (patch, request) = read_json(request).await?;
            let mut issues = Vec::new();
            validate_settings(&patch, false, &mut issues);
            validate(issues)?;
            // Disabling these features can purge biometric identities, transcript names
            // and descriptions. The existing domain handler owns that lifecycle.
            if ["voiceprints", "faceTracking", "screenCapture"]
                .iter()
                .any(|key| patch[*key] == false)
            {
                return Ok(jobs::proxy_privacy(&state, request).await);
            }
            let meeting = db(state.data_dir.clone(), move |conn| {
                store::update_settings(conn, &id, &patch)
            })
            .await?
            .ok_or_else(Error::missing)?;
            Ok(response(StatusCode::OK, json!({"meeting": meeting})))
        }
        (&Method::POST, ["meetings", id, "notices"]) => {
            require_meeting(&state, id).await?;
            let (_, request) = read_json(request).await?;
            Ok(jobs::proxy_privacy(&state, request).await)
        }
        (
            &Method::POST,
            [
                "meetings",
                id,
                "action-items",
                item,
                action @ ("approve" | "reject"),
            ],
        ) => {
            let decision = if *action == "approve" {
                store::Decision::Approved
            } else {
                store::Decision::Rejected
            };
            require_meeting(&state, id).await?;
            if !matches!(role, Role::Admin) {
                return Err(Error::new(
                    StatusCode::FORBIDDEN,
                    match decision {
                        store::Decision::Approved => {
                            "Approving an action item needs the admin token"
                        }
                        store::Decision::Rejected => {
                            "Rejecting an action item needs the admin token"
                        }
                    },
                ));
            }
            if item.len() != 36 || uuid::Uuid::try_parse(item).is_err() {
                return Err(Error::new(StatusCode::BAD_REQUEST, "Invalid request: "));
            }
            let (meeting_id, item) = (id.to_string(), item.to_string());
            let approvals = state.approvals.clone();
            approvals
                .spawn(async move {
                    let note_meeting = meeting_id.clone();
                    let missing = format!("Action item {item} not found");
                    match db(state.data_dir.clone(), move |conn| {
                        store::decide(conn, &meeting_id, &item, decision)
                    })
                    .await?
                    {
                        store::Decided::Done(action_item) => {
                            jobs::write_note(&state, &note_meeting).await;
                            if db(state.data_dir.clone(), move |conn| {
                                store::output_restricted(conn, &note_meeting)
                            })
                            .await?
                            {
                                return Err(Error::new(
                                    StatusCode::CONFLICT,
                                    "Decision recorded. Action item output unavailable while Tulsa cannot verify participant exclusions.",
                                ));
                            }
                            Ok(response(StatusCode::OK, json!({"actionItem": action_item})))
                        }
                        store::Decided::Restricted => Err(Error::new(
                            StatusCode::CONFLICT,
                            "Report output unavailable while Tulsa cannot verify participant exclusions",
                        )),
                        store::Decided::Missing => {
                            Err(Error::new(StatusCode::NOT_FOUND, &missing))
                        }
                        store::Decided::Already(status) => Err(Error::new(
                            StatusCode::CONFLICT,
                            &format!("Action item is already {status}"),
                        )),
                    }
                })
                .await
                .map_err(|_| Error::internal())?
        }
        (&Method::DELETE, ["meetings", id]) => {
            require_meeting(&state, id).await?;
            if !matches!(role, Role::Admin) {
                return Err(Error::new(
                    StatusCode::FORBIDDEN,
                    "Deleting a meeting needs the admin token",
                ));
            }
            let Some(_deletion) = state.live.reserve_delete(id).await else {
                return Err(Error::new(
                    StatusCode::CONFLICT,
                    "A live session is running for this meeting: stop it first",
                ));
            };
            Ok(jobs::proxy(&state, request).await)
        }
        _ => Ok(jobs::proxy(&state, request).await),
    }
}

async fn require_meeting(state: &State, id: &str) -> Result<(), Error> {
    let id = id.to_owned();
    if db(state.data_dir.clone(), move |conn| store::exists(conn, &id)).await? {
        Ok(())
    } else {
        Err(Error::missing())
    }
}

fn list_limit(raw: Option<&str>) -> Result<i64, Error> {
    let Some(raw) = raw.filter(|s| !s.is_empty()) else {
        return Ok(50);
    };
    let number = store::js_trim(raw);
    let radix = match number.as_bytes().get(..2) {
        Some(b"0x" | b"0X") => Some(16),
        Some(b"0b" | b"0B") => Some(2),
        Some(b"0o" | b"0O") => Some(8),
        _ => None,
    };
    let n = if let Some(radix) = radix {
        number[2..]
            .chars()
            .all(|c| c.is_digit(radix))
            .then(|| i64::from_str_radix(&number[2..], radix).ok())
            .flatten()
            .map(|n| n as f64)
    } else {
        number.parse::<f64>().ok()
    };
    n.filter(|n| n.fract() == 0.0 && (1.0..=500.0).contains(n))
        .map(|n| n as i64)
        .ok_or_else(|| {
            Error::new(
                StatusCode::BAD_REQUEST,
                "limit must be a whole number from 1 to 500",
            )
        })
}

async fn list(state: &State, uri: &Uri) -> Result<Response, Error> {
    let Query(query) = Query::<Vec<(String, String)>>::try_from_uri(uri)
        .map_err(|_| Error::new(StatusCode::BAD_REQUEST, "Invalid query"))?;
    let param = |name| {
        query
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    };
    let limit = list_limit(param("limit"))?;
    let client = param("client").map(str::to_owned);
    let meetings = db(state.data_dir.clone(), move |conn| {
        store::list(conn, client, limit)
    })
    .await?;
    Ok(response(StatusCode::OK, json!({"meetings": meetings})))
}

async fn read_json(request: Request<Body>) -> Result<(Value, Request<Body>), Error> {
    if !request
        .headers()
        .get(header::CONTENT_TYPE)
        .is_some_and(|v| v.as_bytes().starts_with(b"application/json"))
    {
        return Err(Error::new(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "Content-Type must be application/json",
        ));
    }
    let (parts, stream) = request.into_parts();
    let body = to_bytes(stream, 1024 * 1024)
        .await
        .map_err(|_| Error::new(StatusCode::PAYLOAD_TOO_LARGE, "Body too large"))?;
    let value = if body.is_empty() {
        json!({})
    } else {
        serde_json::from_str(&String::from_utf8_lossy(&body))
            .map_err(|_| Error::new(StatusCode::BAD_REQUEST, "Invalid JSON"))?
    };
    Ok((value, Request::from_parts(parts, Body::from(body))))
}

fn validate(issues: Vec<String>) -> Result<(), Error> {
    if issues.is_empty() {
        Ok(())
    } else {
        Err(Error(
            StatusCode::BAD_REQUEST,
            format!("Invalid request: {}", issues.join(", ")),
        ))
    }
}

fn validate_settings(settings: &Value, creating: bool, issues: &mut Vec<String>) {
    if !settings.is_object() {
        issues.push(if creating { "settings" } else { "" }.to_owned());
        return;
    }
    for key in [
        "cloudProcessing",
        "voiceprints",
        "faceTracking",
        "screenCapture",
    ] {
        if (settings.get(key).is_some() || (creating && key == "cloudProcessing"))
            && !settings[key].is_boolean()
        {
            issues.push(if creating {
                format!("settings.{key}")
            } else {
                key.to_owned()
            });
        }
    }
}

fn valid_datetime(raw: &str) -> bool {
    let b = raw.as_bytes();
    b.get(10) == Some(&b'T')
        && b.get(17).is_some_and(|s| (b'0'..=b'5').contains(s))
        && (raw.ends_with('Z')
            || b.get(b.len().saturating_sub(6))
                .is_some_and(|s| matches!(s, b'+' | b'-')))
        && chrono::DateTime::parse_from_rfc3339(raw).is_ok()
}

async fn create(state: &State, request: Request<Body>) -> Result<Response, Error> {
    let (body, _) = read_json(request).await?;
    let mut issues = Vec::new();
    if body.is_object() {
        for (key, min, max) in [
            ("title", 1, 200),
            ("clientTag", 1, 64),
            ("projectTag", 0, 64),
        ] {
            if key == "projectTag" && body.get(key).is_none() {
                continue;
            }
            if !body[key]
                .as_str()
                .is_some_and(|s| (min..=max).contains(&s.encode_utf16().count()))
            {
                issues.push(key.to_owned());
            }
        }
        if body.get("occurredAt").is_some()
            && !body["occurredAt"].as_str().is_some_and(valid_datetime)
        {
            issues.push("occurredAt".to_owned());
        }
        validate_settings(&body["settings"], true, &mut issues);
    } else {
        issues.push(String::new());
    }
    validate(issues)?;
    let meeting = db(state.data_dir.clone(), move |conn| {
        let flags = &body["settings"];
        store::create(
            conn,
            body["title"].as_str().unwrap(),
            body["clientTag"].as_str().unwrap(),
            body["projectTag"].as_str(),
            body["occurredAt"].as_str(),
            store::Settings {
                cloud_processing: flags["cloudProcessing"].as_bool().unwrap(),
                voiceprints: flags["voiceprints"] == true,
                face_tracking: flags["faceTracking"] == true,
                screen_capture: flags["screenCapture"] == true,
            },
        )
    })
    .await?;
    Ok(response(StatusCode::CREATED, json!({"meeting":meeting})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_limit_matches_number_then_integer_validation() {
        for input in ["1e2", "100.0", "0x64", " 100 ", "0b1100100"] {
            assert_eq!(list_limit(Some(input)).ok(), Some(100));
        }
        for input in [" ", "0", "501", "1.5", "NaN", "0x+1"] {
            assert!(list_limit(Some(input)).is_err());
        }
        assert_eq!(list_limit(Some("")).ok(), Some(50));
    }

    #[test]
    fn validation_reports_all_setting_paths_in_schema_order() {
        let mut errors = Vec::new();
        validate_settings(
            &json!({"screenCapture":null,"voiceprints":"false","unused":true}),
            true,
            &mut errors,
        );
        assert_eq!(
            errors,
            [
                "settings.cloudProcessing",
                "settings.voiceprints",
                "settings.screenCapture"
            ]
        );
        errors.clear();
        validate_settings(&json!({}), false, &mut errors);
        assert!(errors.is_empty());
    }
}
