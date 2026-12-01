-- СИМ матрица — схема на базата (Cloudflare D1, юрисдикция EU)
-- Двете таблици нямат обща колона/връзка: изследователските отговори
-- се пазят без лични данни, отделно от заявките за консултация.

-- Анонимни отговори за изследването (без име, имейл, IP, точен час)
CREATE TABLE IF NOT EXISTS assessments (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  submitted_on     TEXT    NOT NULL,          -- само дата (YYYY-MM-DD)
  tool_version     TEXT    NOT NULL,
  s_tech           INTEGER NOT NULL,
  s_competency     INTEGER NOT NULL,
  s_standards      INTEGER NOT NULL,
  s_resources      INTEGER NOT NULL,
  s_motivation     INTEGER NOT NULL,
  s_processes      INTEGER NOT NULL,
  s_data           INTEGER NOT NULL,
  s_regulatory     INTEGER NOT NULL,
  s_collaboration  INTEGER NOT NULL,
  s_roles          INTEGER NOT NULL,
  total            INTEGER NOT NULL,
  avg_score        REAL    NOT NULL,
  above_threshold  INTEGER NOT NULL,
  recommended_step TEXT    NOT NULL,
  org_size         TEXT,                       -- контекст (по желание)
  org_profile      TEXT,
  respondent_role  TEXT,
  region           TEXT
);

-- Заявки за консултация (само при изрично съгласие)
CREATE TABLE IF NOT EXISTS contacts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  submitted_at     TEXT    NOT NULL,          -- ISO дата и час (UTC)
  name             TEXT,
  email            TEXT    NOT NULL,
  company          TEXT,
  consent_version  TEXT    NOT NULL,          -- версия на текста на съгласието
  scores           TEXT    NOT NULL,          -- 10 оценки, разделени със запетая
  total            INTEGER NOT NULL,
  recommended_step TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_contacts_submitted_at ON contacts (submitted_at);
