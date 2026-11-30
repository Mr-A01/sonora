-- 0004: allow direct-upload drafts.
--
-- Drafts created by an administrator uploading a file through the admin
-- panel (POST /api/admin/uploads) use source 'direct_upload' and an
-- owner_id of 'admin:<username>'. They are admin-owned: previewable
-- only through the authenticated admin preview path, never through a
-- Telegram signed URL, and they carry no Telegram file/chat/message
-- ids (all nullable). No existing row changes: the table is rebuilt
-- with the widened CHECK only, preserving every column, constraint,
-- and index verbatim. Existing 'telegram_dm' drafts are untouched.
PRAGMA foreign_keys = OFF;

CREATE TABLE drafts_new (
  id                  TEXT PRIMARY KEY,
  owner_id            TEXT NOT NULL,
  telegram_file_id    TEXT,
  telegram_chat_id    TEXT,
  telegram_message_id INTEGER,
  source              TEXT NOT NULL DEFAULT 'telegram_dm'
    CHECK (source IN ('telegram_dm', 'direct_upload')),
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

INSERT INTO drafts_new
  (id, owner_id, telegram_file_id, telegram_chat_id, telegram_message_id,
   source, status, metadata_json, lyrics, failure_reason, pending_edit,
   preview_message_id, idempotency_key, attempts, created_at, updated_at)
SELECT id, owner_id, telegram_file_id, telegram_chat_id, telegram_message_id,
   source, status, metadata_json, lyrics, failure_reason, pending_edit,
   preview_message_id, idempotency_key, attempts, created_at, updated_at
FROM drafts;

DROP TABLE drafts;
ALTER TABLE drafts_new RENAME TO drafts;
CREATE INDEX idx_drafts_status ON drafts(status, created_at);
CREATE INDEX idx_drafts_pending_edit ON drafts(telegram_chat_id, owner_id, updated_at DESC);

PRAGMA foreign_keys = ON;
