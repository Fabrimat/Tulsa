use std::{
    collections::HashMap,
    env,
    net::IpAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::json;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Role {
    Api,
    Mcp,
    Admin,
}

pub(crate) enum AuthError {
    Unauthorized,
    Blocked,
}

impl IntoResponse for AuthError {
    fn into_response(self) -> Response {
        let (code, message) = match self {
            Self::Unauthorized => (StatusCode::UNAUTHORIZED, "Unauthorized"),
            Self::Blocked => (StatusCode::TOO_MANY_REQUESTS, "Too many failed attempts"),
        };
        (code, Json(json!({ "error": message }))).into_response()
    }
}

struct Attempts {
    first: Instant,
    failures: usize,
    blocked_until: Option<Instant>,
}

#[derive(Clone)]
pub(crate) struct Auth {
    secrets: [[u8; 32]; 4],
    attempts: Arc<Mutex<HashMap<IpAddr, Attempts>>>,
}

fn digest(secret: &str) -> [u8; 32] {
    Sha256::digest(secret).into()
}

impl Auth {
    pub(crate) fn load() -> Result<Self, String> {
        let names = [
            "TULSA_API_TOKEN",
            "TULSA_MCP_TOKEN",
            "TULSA_ADMIN_TOKEN",
            "TULSA_LIVE_TOKEN",
        ];
        let mut secrets = [[0; 32]; 4];
        for (index, name) in names.into_iter().enumerate() {
            let value = env::var(name).map_err(|_| format!("{name} is required"))?;
            let lower = value.to_ascii_lowercase();
            let length = value.encode_utf16().count();
            let unique = value.chars().collect::<std::collections::HashSet<_>>();
            if !(32..=512).contains(&length)
                || unique.len() < 10
                || value.chars().any(|c| c.is_whitespace() || c == '\u{feff}')
                || ["<", ">", "openssl", "changeme", "example"]
                    .iter()
                    .any(|word| lower.contains(word))
            {
                return Err(format!("{name} must be a strong distinct role token"));
            }
            let hashed = digest(&value);
            if secrets[..index].contains(&hashed) {
                return Err("The four role tokens must be distinct".into());
            }
            secrets[index] = hashed;
        }
        Ok(Self {
            secrets,
            attempts: Arc::default(),
        })
    }

    pub(crate) fn blocked(&self, address: IpAddr) -> bool {
        let now = Instant::now();
        self.attempts
            .lock()
            .unwrap()
            .get(&address)
            .and_then(|attempt| attempt.blocked_until)
            .is_some_and(|until| now < until)
    }

    fn authenticate(&self, address: IpAddr, authorized: bool) -> Result<(), AuthError> {
        let now = Instant::now();
        let mut attempts = self.attempts.lock().unwrap();
        if attempts
            .get(&address)
            .and_then(|attempt| attempt.blocked_until)
            .is_some_and(|until| now < until)
        {
            return Err(AuthError::Blocked);
        }
        if authorized {
            attempts.remove(&address);
            return Ok(());
        }
        if attempts.len() >= 10_000 && !attempts.contains_key(&address) {
            attempts.retain(|_, entry| {
                entry.blocked_until.is_some_and(|until| now < until)
                    || now.duration_since(entry.first) < Duration::from_secs(600)
            });
            if attempts.len() >= 10_000 {
                return Err(AuthError::Blocked);
            }
        }
        let entry = attempts.entry(address).or_insert(Attempts {
            first: now,
            failures: 0,
            blocked_until: None,
        });
        if entry.blocked_until.is_some()
            || now.duration_since(entry.first) >= Duration::from_secs(600)
        {
            *entry = Attempts {
                first: now,
                failures: 0,
                blocked_until: None,
            };
        }
        entry.failures += 1;
        if entry.failures >= 20 {
            entry.blocked_until = Some(now + Duration::from_secs(900));
        }
        Err(AuthError::Unauthorized)
    }

    pub(crate) fn authorize_http(
        &self,
        address: IpAddr,
        headers: &HeaderMap,
    ) -> Result<Role, AuthError> {
        self.authorize_bearer(address, headers, 0, Role::Api)
    }

    pub(crate) fn authorize_mcp(
        &self,
        address: IpAddr,
        headers: &HeaderMap,
    ) -> Result<Role, AuthError> {
        self.authorize_bearer(address, headers, 1, Role::Mcp)
    }

    fn authorize_bearer(
        &self,
        address: IpAddr,
        headers: &HeaderMap,
        role_index: usize,
        role: Role,
    ) -> Result<Role, AuthError> {
        let token = headers
            .get("authorization")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.strip_prefix("Bearer "))
            .unwrap_or("");
        let hashed = digest(token);
        let role_match = hashed.ct_eq(&self.secrets[role_index]);
        let admin_match = hashed.ct_eq(&self.secrets[2]);
        self.authenticate(address, bool::from(role_match | admin_match))?;
        Ok(if bool::from(admin_match) {
            Role::Admin
        } else {
            role
        })
    }

    pub(crate) fn authorize_live(&self, address: IpAddr, token: &str) -> Result<(), AuthError> {
        self.authenticate(address, bool::from(digest(token).ct_eq(&self.secrets[3])))
    }
}
