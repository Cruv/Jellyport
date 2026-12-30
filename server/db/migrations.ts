import type { DatabaseSync } from 'node:sqlite';
import { RecordsError } from './vault.js';

/** One numbered upgrade (C). It runs once, inside a transaction that also sets `user_version`. */
export interface Migration {
  readonly version: number;
  up(db: DatabaseSync): void;
}

/**
 * The tables of version 1 (C). The values are written out here and not taken from the lists in
 * `server/http/answers.ts`, because a released upgrade never changes: a new value needs a new one.
 */
const VERSION_1 = `
CREATE TABLE settings (
  name TEXT PRIMARY KEY CHECK (name IN ('signin', 'jellyfin', 'emby', 'discord', 'plans', 'switches',
    'backups', 'folders', 'first_start')),
  encrypted BLOB NOT NULL
) STRICT;

CREATE TABLE people (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  discord_id TEXT UNIQUE,
  name TEXT NOT NULL,
  nickname TEXT,
  display_name TEXT,
  joined_at TEXT,
  name_changed_at TEXT,
  in_server INTEGER NOT NULL CHECK (in_server IN (0, 1)),
  roles TEXT NOT NULL CHECK (json_valid(roles)),
  keep TEXT NOT NULL CHECK (keep IN ('plan', 'free')),
  plan TEXT,
  plan_was TEXT,
  plan_smaller INTEGER NOT NULL DEFAULT 0 CHECK (plan_smaller IN (0, 1)),
  plan_smaller_accounts TEXT CHECK (json_valid(plan_smaller_accounts))
    CHECK ((plan_smaller_accounts IS NULL) = (plan_smaller = 0)),
  plan_changed_at TEXT,
  qualifies INTEGER NOT NULL CHECK (qualifies IN (0, 1)),
  qualifies_changed_at TEXT,
  ever_qualified INTEGER NOT NULL CHECK (ever_qualified IN (0, 1)),
  created_at TEXT NOT NULL,
  request_id TEXT UNIQUE
) STRICT;

CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  server TEXT NOT NULL CHECK (server IN ('emby', 'jellyfin')),
  server_id TEXT NOT NULL CHECK (server_id <> ''),
  account_id TEXT NOT NULL CHECK (account_id <> ''),
  name TEXT NOT NULL,
  person_id INTEGER REFERENCES people (id),
  slot INTEGER CHECK (slot IN (1, 2, 3)),
  linked_by TEXT CHECK (linked_by IN ('owner', 'made')),
  set_up_at TEXT,
  is_on INTEGER NOT NULL CHECK (is_on IN (0, 1)),
  off_by TEXT CHECK (off_by IN ('owner', 'plan', 'emby_ended')),
  off_at TEXT,
  protected INTEGER NOT NULL CHECK (protected IN (0, 1)),
  last_seen_at TEXT NOT NULL,
  missing_since TEXT,
  copied_from TEXT CHECK (json_valid(copied_from)),
  copied_at TEXT,
  copy_facts TEXT CHECK (json_valid(copy_facts)),
  UNIQUE (server, server_id, account_id),
  UNIQUE (person_id, server, slot),
  CHECK ((person_id IS NULL) = (slot IS NULL) AND (person_id IS NULL) = (linked_by IS NULL)),
  CHECK (is_on = 0 OR (off_by IS NULL AND off_at IS NULL)),
  CHECK ((copied_from IS NULL) = (copied_at IS NULL)),
  CHECK (server = 'jellyfin' OR (copied_at IS NULL AND copy_facts IS NULL))
) STRICT;

CREATE TABLE not_theirs (
  account_id INTEGER NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  person_id INTEGER NOT NULL REFERENCES people (id),
  PRIMARY KEY (account_id, person_id)
) STRICT;

CREATE TABLE answers (
  person_id INTEGER NOT NULL REFERENCES people (id),
  question TEXT NOT NULL,
  fact TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (person_id, question, fact)
) STRICT;

CREATE TABLE readings (
  service TEXT PRIMARY KEY CHECK (service IN ('discord', 'emby', 'jellyfin')),
  scope TEXT,
  started_at TEXT,
  finished_at TEXT,
  baseline_at TEXT,
  first_at TEXT,
  code TEXT
) STRICT;

CREATE TABLE work (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL,
  person_id INTEGER NOT NULL REFERENCES people (id),
  kind TEXT NOT NULL CHECK (kind IN ('make', 'move', 'copy', 'end_emby', 'turn_off', 'turn_on',
    'send_login')),
  "by" TEXT NOT NULL CHECK ("by" IN ('owner', 'automatic')),
  occasion TEXT,
  state TEXT NOT NULL CHECK (state IN ('held', 'waiting', 'running', 'checking', 'done', 'stopped')),
  waits_for TEXT CHECK (waits_for IN ('next_emby_file', 'discord', 'emby', 'jellyfin')),
  code TEXT,
  facts TEXT NOT NULL CHECK (json_valid(facts)),
  created_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (request_id, person_id),
  CHECK ("by" = 'owner' OR (occasion IS NOT NULL AND kind IN ('make', 'turn_off'))),
  CHECK (state <> 'held' OR "by" = 'automatic'),
  CHECK (waits_for IS NULL OR state = 'waiting'),
  CHECK ((finished_at IS NOT NULL) = (state IN ('done', 'stopped'))),
  CHECK (state <> 'stopped' OR code IS NOT NULL),
  CHECK (code IS NULL OR state IN ('done', 'stopped'))
) STRICT;
-- One automatic act for one change, whatever asks for it (F).
CREATE UNIQUE INDEX work_occasion ON work (person_id, kind, occasion) WHERE occasion IS NOT NULL;

CREATE TABLE steps (
  work_id INTEGER NOT NULL REFERENCES work (id),
  n INTEGER NOT NULL CHECK (n >= 0),
  attempt INTEGER NOT NULL CHECK (attempt >= 1),
  action TEXT NOT NULL CHECK (action IN ('make_account', 'apply_template', 'turn_off', 'turn_on',
    'copy', 'send_login', 'send_emby_off')),
  target TEXT CHECK (json_valid(target)),
  state TEXT NOT NULL CHECK (state IN ('waiting', 'sent', 'done', 'refused', 'unknown', 'not_done')),
  code TEXT,
  facts TEXT NOT NULL CHECK (json_valid(facts)),
  encrypted BLOB,
  sent_at TEXT,
  settled_at TEXT,
  PRIMARY KEY (work_id, n, attempt),
  CHECK (encrypted IS NULL OR action = 'make_account'),
  CHECK ((target IS NULL) = (state = 'waiting')),
  CHECK (state <> 'waiting' OR sent_at IS NULL),
  CHECK (state NOT IN ('sent', 'refused', 'unknown') OR sent_at IS NOT NULL),
  CHECK ((settled_at IS NOT NULL) = (state IN ('done', 'refused', 'not_done'))),
  CHECK ((code IS NOT NULL) = (state IN ('refused', 'unknown', 'not_done')))
) STRICT;

CREATE TABLE logins (
  account_id INTEGER PRIMARY KEY REFERENCES accounts (id) ON DELETE CASCADE,
  encrypted BLOB NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('held', 'sending', 'refused', 'unknown')),
  changed_at TEXT NOT NULL
) STRICT;

CREATE TABLE history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  person_id INTEGER REFERENCES people (id),
  code TEXT NOT NULL,
  facts TEXT NOT NULL CHECK (json_valid(facts))
) STRICT;
CREATE INDEX history_person ON history (person_id, id);

CREATE TABLE saved_state (
  name TEXT PRIMARY KEY CHECK (name IN ('emby_history', 'jellyfin_backup')),
  encrypted BLOB NOT NULL
) STRICT;
`;

/**
 * Every upgrade in order. Add to the end; never change one that was released.
 *
 * An ID is never used twice, also after its row was deleted, because ended work and the history go on
 * naming it. SQLite keeps the highest ID of each table in `sqlite_sequence`, and a new table begins
 * with the rows it was given. So an upgrade that rebuilds a table must carry its row there too,
 * before it drops the old table.
 */
export const MIGRATIONS: readonly Migration[] = [{ version: 1, up: (db) => db.exec(VERSION_1) }];

export function databaseVersion(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()!.user_version);
}

/**
 * Runs what is missing. Each upgrade and its number are saved together or not at all. Foreign keys
 * are off meanwhile, as SQLite asks for: a new value in a list needs a rebuilt table, and dropping
 * the old one would delete the rows that name it. They are checked before each commit instead.
 */
export function migrate(db: DatabaseSync, migrations: readonly Migration[]): void {
  // SQLite ignores this inside a transaction.
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    for (const migration of migrations)
      if (migration.version > databaseVersion(db)) runOne(db, migration);
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

function runOne(db: DatabaseSync, migration: Migration): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    migration.up(db);
    if (db.prepare('PRAGMA foreign_key_check').get())
      throw new RecordsError('An upgrade left a row that names a row that is gone.');
    db.exec(`PRAGMA user_version = ${migration.version}`);
    db.exec('COMMIT');
  } catch (error) {
    // SQLite may have rolled back by itself.
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
