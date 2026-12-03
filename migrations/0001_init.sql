-- Exam Protector: initial schema
-- All times are Unix epoch milliseconds.

CREATE TABLE admins (
  id            INTEGER PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);

CREATE TABLE admin_sessions (
  token_hash TEXT PRIMARY KEY,
  admin_id   INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE student_lists (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE list_students (
  id           INTEGER PRIMARY KEY,
  list_id      INTEGER NOT NULL REFERENCES student_lists(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  student_code TEXT,
  position     INTEGER NOT NULL
);
CREATE INDEX list_students_list ON list_students(list_id, position);

CREATE TABLE exams (
  id              INTEGER PRIMARY KEY,
  title           TEXT NOT NULL,
  duration_min    INTEGER NOT NULL,
  pin             TEXT NOT NULL,
  enabled         INTEGER NOT NULL DEFAULT 0,
  state           TEXT NOT NULL DEFAULT 'idle',   -- idle | running | paused | ended
  started_at      INTEGER,
  paused_at       INTEGER,
  paused_total_ms INTEGER NOT NULL DEFAULT 0,
  ended_at        INTEGER,
  list_id         INTEGER REFERENCES student_lists(id) ON DELETE SET NULL,
  board_visible   INTEGER NOT NULL DEFAULT 1,
  board_name_mode TEXT NOT NULL DEFAULT 'full',   -- full | short | id
  created_at      INTEGER NOT NULL
);

CREATE TABLE questions (
  id       INTEGER PRIMARY KEY,
  exam_id  INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  type     TEXT NOT NULL,              -- mcq | tf
  text     TEXT NOT NULL,
  options  TEXT NOT NULL,              -- JSON array of option strings
  correct  INTEGER NOT NULL            -- index into options; NEVER sent to students
);
CREATE INDEX questions_exam ON questions(exam_id, position);

CREATE TABLE attempts (
  id              INTEGER PRIMARY KEY,
  exam_id         INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  list_student_id INTEGER NOT NULL,
  student_name    TEXT NOT NULL,
  student_code    TEXT,
  device_hash     TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'active',  -- active | submitted
  locked          INTEGER NOT NULL DEFAULT 0,
  violations      INTEGER NOT NULL DEFAULT 0,      -- total, for the log
  strikes         INTEGER NOT NULL DEFAULT 0,      -- since last unlock; 3 => lock
  extra_ms        INTEGER NOT NULL DEFAULT 0,
  q_order         TEXT NOT NULL,                   -- JSON array of question ids
  opt_orders      TEXT NOT NULL,                   -- JSON {questionId: [originalIndex,...]}
  score           INTEGER,
  max_score       INTEGER,
  joined_at       INTEGER NOT NULL,
  last_seen       INTEGER,
  submitted_at    INTEGER,
  submit_reason   TEXT,                            -- student | time | exam_ended
  UNIQUE (exam_id, list_student_id)                -- the name lock
);
CREATE INDEX attempts_device ON attempts(device_hash, status);
CREATE INDEX attempts_exam ON attempts(exam_id, status);
CREATE INDEX attempts_student ON attempts(list_student_id, status);

CREATE TABLE answers (
  attempt_id  INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL,
  choice      INTEGER,                 -- original option index
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (attempt_id, question_id)
);

CREATE TABLE events (
  id         INTEGER PRIMARY KEY,
  exam_id    INTEGER NOT NULL,
  attempt_id INTEGER,
  kind       TEXT NOT NULL,
  level      TEXT NOT NULL,            -- info | warn | alert
  message    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX events_exam ON events(exam_id, id);
CREATE INDEX events_attempt ON events(attempt_id);

CREATE TABLE rate_limits (
  key          TEXT PRIMARY KEY,
  count        INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

CREATE TABLE screens (
  id         INTEGER PRIMARY KEY,
  name       TEXT NOT NULL UNIQUE,
  mode       TEXT NOT NULL DEFAULT 'blank',   -- blank | single | split | rotate
  exam_ids   TEXT NOT NULL DEFAULT '[]',
  rotate_sec INTEGER NOT NULL DEFAULT 15,
  last_seen  INTEGER,
  created_at INTEGER NOT NULL
);
