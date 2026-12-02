/** Append-only list of schema migrations. Never edit an entry once merged. */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE meetings (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    client_tag TEXT NOT NULL,
    project_tag TEXT,
    occurred_at TEXT NOT NULL,
    created_at TEXT NOT NULL,
    status TEXT NOT NULL,
    cloud_processing INTEGER NOT NULL CHECK (cloud_processing IN (0, 1)),
    voiceprints INTEGER NOT NULL DEFAULT 0 CHECK (voiceprints IN (0, 1)),
    face_tracking INTEGER NOT NULL DEFAULT 0 CHECK (face_tracking IN (0, 1)),
    source TEXT
  );
  CREATE INDEX meetings_client ON meetings (client_tag, occurred_at);

  CREATE TABLE people (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    email TEXT,
    created_at TEXT NOT NULL,
    -- Person-level biometric opt-out. Not tied to any meeting, so deleting a
    -- meeting can never erase it. Cleared only by an explicit 'given'.
    biometric_opt_out_at TEXT
  );

  CREATE TABLE participants (
    meeting_id TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    person_id TEXT REFERENCES people (id) ON DELETE SET NULL,
    name TEXT NOT NULL
  );
  CREATE INDEX participants_meeting ON participants (meeting_id);

  CREATE TABLE notices (
    meeting_id TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
    notified_at TEXT,
    channel TEXT,
    biometric_consent TEXT NOT NULL DEFAULT 'unknown'
      CHECK (biometric_consent IN ('unknown', 'given', 'refused', 'withdrawn')),
    consent_recorded_at TEXT,
    note TEXT,
    PRIMARY KEY (meeting_id, person_id)
  );

  CREATE TABLE biometric_templates (
    id TEXT PRIMARY KEY,
    person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('voiceprint', 'face')),
    model TEXT NOT NULL,
    created_at TEXT NOT NULL,
    source_meeting_id TEXT REFERENCES meetings (id) ON DELETE SET NULL,
    ciphertext BLOB NOT NULL
  );
  CREATE INDEX templates_person ON biometric_templates (person_id);

  CREATE TABLE transcripts (
    meeting_id TEXT PRIMARY KEY REFERENCES meetings (id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    produced_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE reports (
    meeting_id TEXT PRIMARY KEY REFERENCES meetings (id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE action_items (
    id TEXT PRIMARY KEY,
    meeting_id TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    owner TEXT,
    due TEXT,
    status TEXT NOT NULL CHECK (status IN ('proposed', 'approved', 'rejected', 'delivered')),
    proposal_ref TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX action_items_meeting ON action_items (meeting_id);

  CREATE TABLE processing_events (
    meeting_id TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    step TEXT NOT NULL,
    location TEXT NOT NULL,
    at TEXT NOT NULL,
    detail TEXT
  );
  CREATE INDEX processing_meeting ON processing_events (meeting_id);
  `,
  // 2: when an identified (eligible) person is on camera. No embeddings here: only who and when.
  `
  CREATE TABLE face_appearances (
    meeting_id TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL REFERENCES people (id) ON DELETE CASCADE,
    track TEXT NOT NULL,
    start_sec REAL NOT NULL,
    end_sec REAL NOT NULL,
    score REAL NOT NULL
  );
  CREATE INDEX face_appearances_meeting ON face_appearances (meeting_id);
  `,
  // 3: Mode B pills, kept with the meeting (text is untrusted: render as plain text).
  `
  CREATE TABLE live_pills (
    id TEXT PRIMARY KEY,
    meeting_id TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    why TEXT NOT NULL,
    sources TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    latency_ms INTEGER NOT NULL,
    dismissed INTEGER NOT NULL DEFAULT 0,
    useful INTEGER
  );
  CREATE INDEX live_pills_meeting ON live_pills (meeting_id);
  `,
  // 4: Mode B screen understanding switch, and the descriptions it produced (no images kept).
  `
  ALTER TABLE meetings ADD COLUMN screen_capture INTEGER NOT NULL DEFAULT 0 CHECK (screen_capture IN (0, 1));
  CREATE TABLE screen_descriptions (
    meeting_id TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    at_ms INTEGER NOT NULL,
    text TEXT NOT NULL
  );
  CREATE INDEX screen_descriptions_meeting ON screen_descriptions (meeting_id);
  `,
  // 5: provenance of participant links, so biometric ones can be removed on opt-out.
  `
  ALTER TABLE participants ADD COLUMN source TEXT;
  `,
  // 6: server-issued, single-use approval references (F3). Only a hash is stored.
  `
  ALTER TABLE action_items ADD COLUMN approval_ref_hash TEXT;
  ALTER TABLE action_items ADD COLUMN approval_ref_issued_at TEXT;
  `
]
