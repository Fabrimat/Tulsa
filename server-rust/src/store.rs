use std::{path::Path, time::Duration};

use chrono::{SecondsFormat, Utc};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Result, Row, TransactionBehavior, params,
};
use serde::Serialize;
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

pub(crate) fn connect(dir: &Path) -> Result<Connection> {
    let conn =
        Connection::open_with_flags(dir.join("tulsa.db"), OpenFlags::SQLITE_OPEN_READ_WRITE)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "foreign_keys", true)?;
    Ok(conn)
}

pub(crate) fn validate(dir: &Path) -> Result<()> {
    let conn = connect(dir)?;
    conn.query_row("SELECT 1 FROM schema_version WHERE version = 6", [], |_| {
        Ok(())
    })?;
    conn.prepare(
        "SELECT id, title, client_tag, project_tag, occurred_at, created_at, status, source,
        cloud_processing, voiceprints, face_tracking, screen_capture FROM meetings LIMIT 0",
    )?;
    Ok(())
}

fn slugify(input: &str) -> String {
    let normalized: String = input
        .nfkd()
        .filter(|c| !('\u{0300}'..='\u{036f}').contains(c))
        .collect();
    normalized
        .to_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .chars()
        .take(64)
        .collect()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Meeting {
    id: String,
    title: String,
    client_tag: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_tag: Option<String>,
    occurred_at: String,
    created_at: String,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    settings: Settings,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Settings {
    pub cloud_processing: bool,
    pub voiceprints: bool,
    pub face_tracking: bool,
    pub screen_capture: bool,
}

impl Meeting {
    fn read(row: &Row<'_>) -> Result<Self> {
        Ok(Self {
            id: row.get("id")?,
            title: row.get("title")?,
            client_tag: row.get("client_tag")?,
            project_tag: row.get("project_tag")?,
            occurred_at: row.get("occurred_at")?,
            created_at: row.get("created_at")?,
            status: row.get("status")?,
            source: row.get("source")?,
            settings: Settings {
                cloud_processing: row.get("cloud_processing")?,
                voiceprints: row.get("voiceprints")?,
                face_tracking: row.get("face_tracking")?,
                screen_capture: row.get("screen_capture")?,
            },
        })
    }
}

pub(crate) fn list(conn: &Connection, client: Option<String>, limit: i64) -> Result<Vec<Meeting>> {
    if let Some(client) = client.filter(|c| !c.is_empty()) {
        conn.prepare(
            "SELECT * FROM meetings WHERE client_tag = ? ORDER BY occurred_at DESC LIMIT ?",
        )?
        .query_map(params![slugify(&client), limit], Meeting::read)?
        .collect()
    } else {
        conn.prepare("SELECT * FROM meetings ORDER BY occurred_at DESC LIMIT ?")?
            .query_map([limit], Meeting::read)?
            .collect()
    }
}

pub(crate) fn exists(conn: &Connection, id: &str) -> Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM meetings WHERE id=?)",
        [id],
        |r| r.get(0),
    )
}

// ECMAScript String.trim includes the BOM and excludes the C1 NEXT LINE character.
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

pub(crate) fn create(
    conn: &Connection,
    title: &str,
    client_tag: &str,
    project_tag: Option<&str>,
    occurred_at: Option<&str>,
    settings: Settings,
) -> Result<Meeting> {
    let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let title = js_trim(title);
    let meeting = Meeting {
        id: Uuid::new_v4().to_string(),
        title: if title.is_empty() {
            "Untitled meeting"
        } else {
            title
        }
        .into(),
        client_tag: slugify(client_tag),
        project_tag: project_tag.filter(|s| !s.is_empty()).map(slugify),
        occurred_at: occurred_at.unwrap_or(&now).to_owned(),
        created_at: now,
        status: "created".into(),
        source: None,
        settings,
    };
    if meeting.client_tag.is_empty() {
        return Err(rusqlite::Error::InvalidQuery);
    }
    conn.execute("INSERT INTO meetings (id,title,client_tag,project_tag,occurred_at,created_at,status,cloud_processing,voiceprints,face_tracking,screen_capture)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)", params![meeting.id, meeting.title, meeting.client_tag, meeting.project_tag, meeting.occurred_at, meeting.created_at,
        meeting.status, meeting.settings.cloud_processing, meeting.settings.voiceprints, meeting.settings.face_tracking, meeting.settings.screen_capture])?;
    Ok(meeting)
}

pub(crate) fn update_settings(
    conn: &Connection,
    id: &str,
    patch: &Value,
) -> Result<Option<Meeting>> {
    conn.query_row(
        "UPDATE meetings SET cloud_processing = COALESCE(?1, cloud_processing),
                voiceprints = COALESCE(?2, voiceprints), face_tracking = COALESCE(?3, face_tracking),
                screen_capture = COALESCE(?4, screen_capture)
         WHERE id = ?5 RETURNING *",
        params![patch["cloudProcessing"].as_bool(), patch["voiceprints"].as_bool(),
            patch["faceTracking"].as_bool(), patch["screenCapture"].as_bool(), id],
        Meeting::read,
    ).optional()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ActionItem {
    id: String,
    meeting_id: String,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    due: Option<String>,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    proposal_ref: Option<String>,
    updated_at: String,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Decision {
    Approved,
    Rejected,
}

impl Decision {
    fn status(self) -> &'static str {
        match self {
            Self::Approved => "approved",
            Self::Rejected => "rejected",
        }
    }
}

pub(crate) enum Decided {
    Done(ActionItem),
    Already(String),
    Missing,
    Restricted,
}

// Match excludedPeople(): any person-wide opt-out or a refused/withdrawn notice
// in this meeting restricts outputs whose attribution cannot be verified.
pub(crate) fn output_restricted(conn: &Connection, meeting: &str) -> Result<bool> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM people WHERE biometric_opt_out_at IS NOT NULL)
             OR EXISTS(SELECT 1 FROM notices WHERE meeting_id = ?1
                       AND biometric_consent IN ('refused', 'withdrawn'))",
        [meeting],
        |row| row.get(0),
    )
}

/// A direct human decision on a proposed item: approve or reject. Clears any outstanding
/// approval reference, like Node's `decideActionItemAsHuman`.
pub(crate) fn decide(
    conn: &mut Connection,
    meeting: &str,
    item: &str,
    decision: Decision,
) -> Result<Decided> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let status = tx
        .query_row(
            "SELECT status FROM action_items WHERE meeting_id = ? AND id = ?",
            params![meeting, item],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let Some(status) = status else {
        return Ok(Decided::Missing);
    };
    if output_restricted(&tx, meeting)? {
        return Ok(Decided::Restricted);
    }
    if status != "proposed" {
        return Ok(Decided::Already(status));
    }

    let now = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
    let updated = tx.query_row(
        "UPDATE action_items SET status = ?1, approval_ref_hash = NULL, updated_at = ?2
         WHERE meeting_id = ?3 AND id = ?4 AND status = 'proposed' RETURNING *",
        params![decision.status(), now, meeting, item],
        |row| {
            Ok(ActionItem {
                id: row.get("id")?,
                meeting_id: row.get("meeting_id")?,
                text: row.get("text")?,
                owner: row.get("owner")?,
                due: row.get("due")?,
                status: row.get("status")?,
                proposal_ref: row.get("proposal_ref")?,
                updated_at: row.get("updated_at")?,
            })
        },
    )?;
    tx.commit()?;
    Ok(Decided::Done(updated))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn normalizes_tags_like_existing_rows() {
        assert_eq!(slugify("  Crème Brûlée / ﬁlm  "), "creme-brulee-film");
        assert_eq!(
            slugify(&format!("{} 1", "x".repeat(63))),
            format!("{}-", "x".repeat(63))
        );
    }

    #[test]
    fn approval_retains_reference_when_excluded_and_rechecks_current_policy() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE people (id TEXT, biometric_opt_out_at TEXT);
             CREATE TABLE notices (meeting_id TEXT, person_id TEXT, biometric_consent TEXT);
             CREATE TABLE action_items (
                 id TEXT, meeting_id TEXT, text TEXT, owner TEXT, due TEXT, status TEXT,
                 proposal_ref TEXT, updated_at TEXT, approval_ref_hash TEXT
             );
             INSERT INTO action_items VALUES
                ('item', 'meeting', 'Synthetic action', NULL, NULL, 'proposed', NULL, 'old', 'ref');
             INSERT INTO people VALUES ('person', 'date');
             INSERT INTO notices VALUES ('meeting', 'person', 'given');",
        )
        .unwrap();

        assert!(matches!(
            decide(&mut conn, "other", "item", Decision::Approved).unwrap(),
            Decided::Missing
        ));
        assert!(matches!(
            decide(&mut conn, "meeting", "item", Decision::Rejected).unwrap(),
            Decided::Restricted
        ));

        conn.execute_batch(
            "UPDATE people SET biometric_opt_out_at = NULL;
             UPDATE notices SET biometric_consent = 'withdrawn';",
        )
        .unwrap();
        assert!(!output_restricted(&conn, "other").unwrap());
        assert!(matches!(
            decide(&mut conn, "meeting", "item", Decision::Rejected).unwrap(),
            Decided::Restricted
        ));

        let (status, reference): (String, String) = conn
            .query_row(
                "SELECT status, approval_ref_hash FROM action_items",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!((status.as_str(), reference.as_str()), ("proposed", "ref"));

        conn.execute("UPDATE notices SET biometric_consent = 'given'", [])
            .unwrap();
        assert!(matches!(
            decide(&mut conn, "meeting", "item", Decision::Approved).unwrap(),
            Decided::Done(item) if item.status == "approved"
        ));
        let reference: Option<String> = conn
            .query_row("SELECT approval_ref_hash FROM action_items", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert!(reference.is_none());
        assert!(!output_restricted(&conn, "meeting").unwrap());

        assert!(matches!(
            decide(&mut conn, "meeting", "item", Decision::Rejected).unwrap(),
            Decided::Already(status) if status == "approved"
        ));

        conn.execute_batch(
            "INSERT INTO action_items VALUES
                ('second', 'meeting', 'Synthetic second', NULL, NULL, 'proposed', NULL, 'old', 'ref2');",
        )
        .unwrap();
        assert!(matches!(
            decide(&mut conn, "other", "second", Decision::Rejected).unwrap(),
            Decided::Missing
        ));
        assert!(matches!(
            decide(&mut conn, "meeting", "second", Decision::Rejected).unwrap(),
            Decided::Done(item) if item.status == "rejected" && item.id == "second"
        ));
        let (status, reference): (String, Option<String>) = conn
            .query_row(
                "SELECT status, approval_ref_hash FROM action_items WHERE id = 'second'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!((status.as_str(), reference), ("rejected", None));
        assert!(matches!(
            decide(&mut conn, "meeting", "second", Decision::Approved).unwrap(),
            Decided::Already(status) if status == "rejected"
        ));

        conn.execute("UPDATE notices SET biometric_consent = 'refused'", [])
            .unwrap();
        assert!(output_restricted(&conn, "meeting").unwrap());
    }
}
