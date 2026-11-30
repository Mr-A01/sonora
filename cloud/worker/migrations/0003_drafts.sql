-- 0003: owner-only Telegram drafts (interactive ingestion).
--
-- Channel-source ingestion (0001) is unchanged. A draft is the unit of work
-- for one audio file sent to the bot in a private chat by an owner. Nothing
-- is published from a draft without an explicit owner approval: the draft
-- state machine ends in 'published' only after the owner presses Approve,
-- and the public manifest only ever exposes tracks with status='ready'.
--
-- A draft shares its id with the tracks row created for it in 'pending'
-- status. That row stays invisible to the manifest until approval flips it
-- to 'ready', and sharing the id lets the Dropbox pool (track_storage,
-- which references tracks) and the existing deletion cleanup work for
-- drafts without a second storage key. telegram_updates already exists
-- from 0001 with update_id as its primary key and is reused for webhook
-- dedupe; only a processed_at column is added here for parity with the
-- draft workflow's bookkeeping.
PRAGMA foreign_keys = ON;

CREATE TABLE drafts (
  id                  TEXT PRIMARY KEY,
  owner_id            TEXT NOT NULL,
  telegram_file_id    TEXT,
  telegram_chat_id    TEXT,
  telegram_message_id INTEGER,
  source              TEXT NOT NULL DEFAULT 'telegram_dm'
    CHECK (source IN ('telegram_dm')),
  status              TEXT NOT NULL DEFAULT 'received'
    CHECK (status IN ('received','downloading','processing','awaiting_review','approved','publishing','published','failed','discarded')),
  metadata_json       TEXT NOT NULL DEFAULT '{}',
  lyrics              TEXT,
  failure_reason      TEXT,
  pending_edit        TEXT,
  preview_message_id  INTEGER,
  idempotency_key     TEXT NOT NULL UNIQUE,
  attempts            INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (telegram_chat_id, telegram_message_id)
);
CREATE INDEX idx_drafts_status ON drafts(status, created_at);
CREATE INDEX idx_drafts_pending_edit ON drafts(telegram_chat_id, owner_id, updated_at DESC);

ALTER TABLE telegram_updates ADD COLUMN processed_at TEXT;
