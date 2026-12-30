-- AIVORA - database schema
-- Safe to run repeatedly (idempotent).

CREATE TABLE IF NOT EXISTS users (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT        NOT NULL,
  email         TEXT        NOT NULL UNIQUE,
  password_hash TEXT        NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT        PRIMARY KEY,
  user_id    BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Sessions expire so a stolen token is not valid forever.
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ NOT NULL
  DEFAULT (now() + interval '30 days');

CREATE TABLE IF NOT EXISTS chats (
  id          BIGSERIAL   PRIMARY KEY,
  user_id     BIGINT      REFERENCES users(id) ON DELETE CASCADE,
  session_id  TEXT,
  user_prompt TEXT        NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ai_responses (
  id            BIGSERIAL   PRIMARY KEY,
  chat_id       BIGINT      NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  box_label     TEXT,
  provider      TEXT,
  model         TEXT,
  response_text TEXT,
  status        TEXT        NOT NULL DEFAULT 'ok',
  error_message TEXT,
  latency_ms    INTEGER,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Section activity: a single log for every section of the site
-- (entertainment views, news reads/searches, study fields, quiz results).
CREATE TABLE IF NOT EXISTS activity (
  id         BIGSERIAL   PRIMARY KEY,
  user_id    BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  section    TEXT        NOT NULL,
  action     TEXT        NOT NULL,
  ref_id     TEXT,
  title      TEXT,
  meta       JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Saved items (bookmarks) from any section.
CREATE TABLE IF NOT EXISTS bookmarks (
  id         BIGSERIAL   PRIMARY KEY,
  user_id    BIGINT      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  section    TEXT        NOT NULL,
  ref_id     TEXT        NOT NULL,
  title      TEXT        NOT NULL,
  subtitle   TEXT,
  image      TEXT,
  url        TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, section, ref_id)
);

CREATE INDEX IF NOT EXISTS idx_ai_responses_chat ON ai_responses(chat_id);
CREATE INDEX IF NOT EXISTS idx_chats_user         ON chats(user_id);
CREATE INDEX IF NOT EXISTS idx_chats_created      ON chats(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user      ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires   ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_activity_user      ON activity(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_section   ON activity(user_id, section, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bookmarks_user     ON bookmarks(user_id, created_at DESC);
