-- 0002: Dropbox-only storage. R2 was removed; no R2 binding, object, or
-- provider remains. track_storage is rebuilt so its provider CHECK admits
-- only 'dropbox'. Existing 'dropbox' rows are preserved verbatim (plus the
-- new object_type / account / content-type columns, NULL where unknown);
-- legacy 'r2' rows are not carried forward because the objects they
-- referenced no longer exist. The remote SONORA D1 database held no rows
-- when this migration was written, so nothing is lost by the rebuild.
PRAGMA foreign_keys = OFF;

CREATE TABLE track_storage_new (
  track_id          TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  provider          TEXT NOT NULL CHECK (provider IN ('dropbox')),
  object_key        TEXT NOT NULL,
  object_type       TEXT NOT NULL DEFAULT 'audio' CHECK (object_type IN ('audio', 'cover')),
  dropbox_account_id TEXT,
  content_type      TEXT,
  state             TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'uploading', 'stored', 'failed', 'deleted')),
  size_bytes        INTEGER,
  checksum          TEXT,
  idempotency_key   TEXT NOT NULL,
  last_error        TEXT,
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (track_id, provider, object_key)
);

INSERT INTO track_storage_new
  (track_id, provider, object_key, object_type, dropbox_account_id, content_type,
   state, size_bytes, checksum, idempotency_key, last_error, updated_at)
SELECT track_id, provider, object_key, 'audio', NULL, NULL,
       state, size_bytes, checksum, idempotency_key, last_error, updated_at
FROM track_storage
WHERE provider = 'dropbox';

DROP TABLE track_storage;
ALTER TABLE track_storage_new RENAME TO track_storage;

PRAGMA foreign_keys = ON;

-- The legacy R2 object-key columns are gone; the canonical locations are
-- tracks.dropbox_path / dropbox_cover_path plus the track_storage rows.
DROP INDEX IF EXISTS idx_tracks_cover;
ALTER TABLE tracks DROP COLUMN cover_key;
ALTER TABLE tracks DROP COLUMN audio_key;
ALTER TABLE tracks ADD COLUMN dropbox_cover_account_id TEXT;
ALTER TABLE tracks ADD COLUMN dropbox_cover_path TEXT;

-- Dropbox account identity, filled in by the account health check so the
-- admin UI can show which Dropbox account an entry belongs to.
ALTER TABLE dropbox_accounts ADD COLUMN account_id TEXT;
ALTER TABLE dropbox_accounts ADD COLUMN display_name TEXT;
ALTER TABLE dropbox_accounts ADD COLUMN last_verified_at TEXT;
