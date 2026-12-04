//! The browser client under `/app/`. A flat directory is scanned once at startup into a
//! name -> file map. Requests only look names up in that map: request input is never joined
//! onto a filesystem path. These routes never touch authentication or its throttle.

use std::{
    collections::HashMap,
    fs, io,
    io::Read,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    sync::Arc,
};

use axum::{
    Router,
    body::Body,
    extract::State as AppState,
    http::{HeaderMap, HeaderValue, StatusCode, Uri, header},
    response::{IntoResponse, Response},
    routing::get,
};

use crate::{State, net};

const MAX_FILE: u64 = 4 * 1024 * 1024;
const MAX_NAME: usize = 100;
const BASE_CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; media-src 'self' blob:; worker-src 'self'; manifest-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

pub(crate) struct WebApp {
    files: HashMap<String, (PathBuf, &'static str)>,
    headers: HeaderMap,
}

fn content_type(name: &str) -> Option<&'static str> {
    let (_, extension) = name.rsplit_once('.')?;
    Some(match extension {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "webmanifest" => "application/manifest+json",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "ico" => "image/x-icon",
        "txt" => "text/plain; charset=utf-8",
        _ => return None,
    })
}

/// `^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$`
fn valid_name(name: &str) -> bool {
    name.len() <= MAX_NAME
        && name
            .as_bytes()
            .first()
            .is_some_and(|first| first.is_ascii_alphanumeric())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn csp(origins: &[String]) -> String {
    let sources = net::websocket_sources(origins);
    if sources.is_empty() {
        return BASE_CSP.to_owned();
    }
    BASE_CSP.replacen(
        "connect-src 'self'",
        &format!("connect-src 'self' {}", sources.join(" ")),
        1,
    )
}

impl WebApp {
    /// Scans `dir` once. A missing or unreadable directory yields an empty app (404s).
    pub(crate) fn load(dir: &Path, origins: &[String]) -> Self {
        let mut headers = HeaderMap::new();
        let policy = csp(origins);
        for (name, value) in [
            ("content-security-policy", policy.as_str()),
            ("x-content-type-options", "nosniff"),
            ("referrer-policy", "no-referrer"),
            ("x-frame-options", "DENY"),
            ("cross-origin-opener-policy", "same-origin"),
            ("cross-origin-resource-policy", "same-origin"),
            (
                "permissions-policy",
                "microphone=(self), camera=(), geolocation=()",
            ),
            ("cache-control", "no-cache"),
        ] {
            headers.insert(name, net::header(value));
        }
        let files = match scan(dir) {
            Ok((files, skipped)) => {
                eprintln!(
                    "tulsa-server web app: {} files from {}, {skipped} skipped",
                    files.len(),
                    dir.display()
                );
                files
            }
            Err(error) => {
                eprintln!(
                    "tulsa-server web app unavailable: cannot read {} ({})",
                    dir.display(),
                    error.kind()
                );
                HashMap::new()
            }
        };
        Self { files, headers }
    }

    fn respond(&self, status: StatusCode, content_type: &'static str, body: Body) -> Response {
        let mut response = (status, body).into_response();
        let headers = response.headers_mut();
        headers.extend(self.headers.clone());
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
        response
    }

    fn not_found(&self) -> Response {
        self.respond(
            StatusCode::NOT_FOUND,
            "text/plain; charset=utf-8",
            Body::from("Not found"),
        )
    }

    async fn serve(&self, name: &str) -> Response {
        let Some((path, content_type)) = self.files.get(name) else {
            return self.not_found();
        };
        let path = path.clone();
        match tokio::task::spawn_blocking(move || read(&path)).await {
            Ok(Ok(bytes)) => self.respond(StatusCode::OK, content_type, Body::from(bytes)),
            _ => self.not_found(),
        }
    }
}

type Files = HashMap<String, (PathBuf, &'static str)>;

fn scan(dir: &Path) -> io::Result<(Files, usize)> {
    let mut files = HashMap::new();
    let mut skipped = 0;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let accepted = entry.file_name().to_str().and_then(|name| {
            let content_type = content_type(name).filter(|_| valid_name(name))?;
            // file_type() and symlink_metadata() do not follow symlinks.
            let metadata = fs::symlink_metadata(entry.path()).ok()?;
            (metadata.file_type().is_file() && metadata.len() <= MAX_FILE)
                .then(|| (name.to_owned(), (entry.path(), content_type)))
        });
        match accepted {
            Some((name, file)) => {
                files.insert(name, file);
            }
            None => skipped += 1,
        }
    }
    Ok((files, skipped))
}

/// `O_NOFOLLOW` without a libc dependency: the value differs by architecture.
#[cfg(all(
    target_os = "linux",
    any(
        target_arch = "aarch64",
        target_arch = "arm",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    )
))]
const O_NOFOLLOW: i32 = 0o100000;
#[cfg(all(
    target_os = "linux",
    not(any(
        target_arch = "aarch64",
        target_arch = "arm",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    ))
))]
const O_NOFOLLOW: i32 = 0o400000;
#[cfg(target_os = "macos")]
const O_NOFOLLOW: i32 = 0x0100;

/// Re-checks at request time on the opened handle itself, so there is no window between the
/// check and the read: `O_NOFOLLOW` refuses a symlink in the final component, and the
/// handle's own metadata must still be a regular file within the size cap.
fn read(path: &Path) -> io::Result<Vec<u8>> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(O_NOFOLLOW)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_FILE {
        return Err(io::Error::other("not servable"));
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_FILE + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_FILE {
        return Err(io::Error::other("file grew past the cap"));
    }
    Ok(bytes)
}

pub(crate) fn router() -> Router<State> {
    Router::new()
        .route("/app", get(redirect).fallback(not_allowed))
        .route("/app/", get(index).fallback(not_allowed))
        .route("/app/{*rest}", get(file).fallback(not_allowed))
}

async fn redirect(AppState(state): AppState<State>) -> Response {
    let mut response = state.web.respond(
        StatusCode::PERMANENT_REDIRECT,
        "text/plain; charset=utf-8",
        Body::empty(),
    );
    response
        .headers_mut()
        .insert(header::LOCATION, HeaderValue::from_static("/app/"));
    response
}

async fn not_allowed(AppState(state): AppState<State>) -> Response {
    let mut response = state.web.respond(
        StatusCode::METHOD_NOT_ALLOWED,
        "text/plain; charset=utf-8",
        Body::from("Method not allowed"),
    );
    response
        .headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
    response
}

async fn index(AppState(state): AppState<State>) -> Response {
    state.web.serve("index.html").await
}

async fn file(AppState(state): AppState<State>, uri: Uri) -> Response {
    // The raw path, not a percent-decoded extractor: encoded names never match the map.
    match uri.path().strip_prefix("/app/") {
        Some(name) if valid_name(name) => state.web.serve(name).await,
        _ => state.web.not_found(),
    }
}

pub(crate) type Shared = Arc<WebApp>;

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn validates_names_and_extensions() {
        for name in [
            "index.html",
            "app.js",
            "app.css",
            "manifest.webmanifest",
            "icon-192.png",
            "a_b.c-d.svg",
            "sw.js",
        ] {
            assert!(valid_name(name) && content_type(name).is_some(), "{name}");
        }
        for name in [
            "",
            ".hidden.js",
            "-x.js",
            "_x.js",
            "a/b.js",
            "a\\b.js",
            "%2e%2e",
            "app%2Ejs",
            "a b.js",
            "ünï.js",
            &format!("{}.js", "a".repeat(98)),
        ] {
            assert!(!valid_name(name), "{name:?}");
        }
        assert!(valid_name(&format!("{}.js", "a".repeat(97))));
        for name in [
            "app.exe",
            "app",
            "app.JS",
            "app.map",
            "app.wasm",
            "app.html.bak",
        ] {
            assert!(content_type(name).is_none(), "{name}");
        }
        assert_eq!(
            content_type("app.js"),
            Some("text/javascript; charset=utf-8")
        );
        assert_eq!(
            content_type("manifest.webmanifest"),
            Some("application/manifest+json")
        );
    }

    #[test]
    fn scans_only_flat_regular_allowlisted_files() {
        let dir = temp();
        let path = dir.path();
        fs::write(path.join("index.html"), "<!doctype html>").unwrap();
        fs::write(path.join("app.js"), "export {}").unwrap();
        fs::write(path.join(".env"), "SECRET=1").unwrap();
        fs::write(path.join("notes.md"), "x").unwrap();
        fs::write(path.join("big.js"), vec![b' '; MAX_FILE as usize + 1]).unwrap();
        fs::create_dir(path.join("nested.js")).unwrap();
        fs::write(path.join("nested.js").join("inner.js"), "x").unwrap();
        let outside = temp();
        fs::write(outside.path().join("secret.txt"), "synthetic secret").unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.txt"), path.join("link.txt"))
            .unwrap();
        let (files, skipped) = scan(path).unwrap();
        let mut names: Vec<_> = files.keys().cloned().collect();
        names.sort();
        assert_eq!(names, ["app.js", "index.html"]);
        assert_eq!(skipped, 5);
        assert!(scan(&path.join("missing")).is_err());
    }

    #[tokio::test]
    async fn serves_mapped_files_with_security_headers_and_404s_otherwise() {
        let dir = temp();
        fs::write(dir.path().join("index.html"), "<!doctype html>").unwrap();
        fs::write(dir.path().join("app.js"), "export {}").unwrap();
        let app = WebApp::load(
            dir.path(),
            &net::parse_origins("https://tulsa-host.example-tailnet.ts.net").unwrap(),
        );
        let response = app.serve("app.js").await;
        assert_eq!(response.status(), StatusCode::OK);
        let headers = response.headers();
        assert_eq!(headers["content-type"], "text/javascript; charset=utf-8");
        assert_eq!(headers["cache-control"], "no-cache");
        assert_eq!(headers["x-content-type-options"], "nosniff");
        assert_eq!(headers["x-frame-options"], "DENY");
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
        assert!(headers.get("service-worker-allowed").is_none());

        for missing in ["missing.js", "../app.js", "index.htm"] {
            let response = app.serve(missing).await;
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            assert_eq!(response.headers()["x-frame-options"], "DENY");
        }

        // Replaced after the scan by a symlink or an oversized file: refused at read time.
        let outside = temp();
        fs::write(outside.path().join("secret.js"), "synthetic secret").unwrap();
        fs::remove_file(dir.path().join("app.js")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.js"), dir.path().join("app.js"))
            .unwrap();
        assert_eq!(app.serve("app.js").await.status(), StatusCode::NOT_FOUND);
        fs::write(
            dir.path().join("index.html"),
            vec![b' '; MAX_FILE as usize + 1],
        )
        .unwrap();
        assert_eq!(
            app.serve("index.html").await.status(),
            StatusCode::NOT_FOUND
        );

        // The flag itself: opening a symlink fails with ELOOP, a regular file opens.
        assert!(read(&dir.path().join("app.js")).is_err());
        fs::write(outside.path().join("plain.js"), "x").unwrap();
        assert_eq!(read(&outside.path().join("plain.js")).unwrap(), b"x");
        #[cfg(target_os = "linux")]
        assert_eq!(
            fs::OpenOptions::new()
                .read(true)
                .custom_flags(O_NOFOLLOW)
                .open(dir.path().join("app.js"))
                .unwrap_err()
                .raw_os_error(),
            Some(40)
        );

        let empty = WebApp::load(&dir.path().join("missing"), &[]);
        assert_eq!(
            empty.serve("index.html").await.status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            empty.headers["content-security-policy"],
            HeaderValue::from_static(BASE_CSP)
        );
    }
}
