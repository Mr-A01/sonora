-- 0005: Telegram-only management.
--
-- Additions only; nothing is dropped and no existing constraint is
-- altered. Legacy tables and columns are intentionally retained unused:
--   * sources, admins, sessions (web admin / channel ingestion, removed)
--   * lyrics table and drafts.lyrics column (lyrics/transcription removed)
--   * oauth_states.admin_id (Dropbox OAuth now originates in Telegram)
--   * drafts.source CHECK still admits 'direct_upload' for legacy rows;
--     createDraft rejects any non-'telegram_dm' source in code.
--
-- New in this migration:
--   * owner_sequences + drafts.owner_sequence: per-owner durable
--     sequencing so drafts from one owner are processed in arrival
--     order (see src/jobs/ordering.js). Nullable for legacy rows.
--   * pending_edits: published-track edits awaiting the owner's reply
--     value (see routes/telegram.js).
--   * oauth_states owner/chat/purpose/used_at: Dropbox OAuth states
--     created from a Telegram /dropbox command, consumed once by
--     the /api/dropbox/callback handler.
--   * error_log.code: machine-readable error code alongside the
--     existing category column (kept for compatibility).
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS owner_sequences (
  owner_id      TEXT PRIMARY KEY,
  last_sequence INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE drafts ADD COLUMN owner_sequence INTEGER;
CREATE INDEX IF NOT EXISTS idx_drafts_owner_sequence ON drafts(owner_id, owner_sequence);

CREATE TABLE IF NOT EXISTS pending_edits (
  id         TEXT PRIMARY KEY,
  owner_id   TEXT NOT NULL,
  track_id   TEXT NOT NULL,
  field      TEXT NOT NULL CHECK (field IN ('title', 'artist', 'album', 'year', 'genre')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_pending_edits_owner_track ON pending_edits(owner_id, track_id);

ALTER TABLE oauth_states ADD COLUMN owner_id TEXT;
ALTER TABLE oauth_states ADD COLUMN chat_id TEXT;
ALTER TABLE oauth_states ADD COLUMN purpose TEXT NOT NULL DEFAULT 'dropbox_connect';
ALTER TABLE oauth_states ADD COLUMN used_at TEXT;

ALTER TABLE error_log ADD COLUMN code TEXT;
