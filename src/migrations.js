'use strict';

function migrateSessionStatus(db) {
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sessions'").get()?.sql || '';
  if (schema.includes("'terminated'")) return false;

  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(`
        CREATE TABLE sessions_new (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          exam_id         INTEGER NOT NULL REFERENCES exams(id),
          user_id         INTEGER NOT NULL REFERENCES users(id),
          started_at      INTEGER NOT NULL,
          deadline        INTEGER NOT NULL,
          submitted_at    INTEGER,
          status          TEXT NOT NULL DEFAULT 'in_progress'
                          CHECK (status IN ('in_progress','submitted','expired','terminated')),
          answers         TEXT NOT NULL DEFAULT '{}',
          integrity       INTEGER NOT NULL DEFAULT 100,
          correct         INTEGER,
          total           INTEGER,
          has_devices     INTEGER NOT NULL DEFAULT 0,
          reviewed        INTEGER NOT NULL DEFAULT 0,
          reviewer_note   TEXT NOT NULL DEFAULT ''
        );
        INSERT INTO sessions_new (
          id, exam_id, user_id, started_at, deadline, submitted_at, status,
          answers, integrity, correct, total, has_devices, reviewed, reviewer_note
        ) SELECT
          id, exam_id, user_id, started_at, deadline, submitted_at, status,
          answers, integrity, correct, total, has_devices, reviewed, reviewer_note
        FROM sessions;
        DROP TABLE sessions;
        ALTER TABLE sessions_new RENAME TO sessions;
        CREATE INDEX idx_sessions_user ON sessions(user_id);
        CREATE INDEX idx_sessions_exam ON sessions(exam_id);
      `);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  const broken = db.pragma('foreign_key_check');
  if (broken.length) throw new Error('Session status migration produced foreign key violations');
  return true;
}

module.exports = { migrateSessionStatus };
