/**
 * A row of the database becomes a record. This is the one home for turning a text or a number of a
 * row into one of our IDs, an outside ID, an occasion or a code (section 5, the homes of casts).
 */
import type { SQLOutputValue } from 'node:sqlite';
import type {
  Account,
  KeptLogin,
  LeftAnswer,
  NotTheirs,
  Person,
  Reading,
  Step,
  Work,
} from '../contracts.js';
import type { HistoryLine } from '../http/answers.js';

export type Row = Readonly<Record<string, SQLOutputValue>>;

/** Columns that need no change except JSON and yes-or-no, which SQLite has no type for. */
function record<T>(row: Row, columns: { json?: readonly string[]; yes_no?: readonly string[] }): T {
  const made: Record<string, unknown> = { ...row };
  for (const name of columns.json ?? [])
    made[name] = row[name] === null ? null : JSON.parse(String(row[name]));
  for (const name of columns.yes_no ?? []) made[name] = row[name] === 1;
  return made as T;
}

/** The columns are named, so that an `encrypted` one is never read by accident. */
export const PEOPLE = `SELECT id, discord_id, name, nickname, display_name, joined_at,
  name_changed_at, in_server, roles, keep, plan, plan_was, plan_smaller, plan_smaller_accounts,
  plan_changed_at, qualifies, qualifies_changed_at, ever_qualified, created_at, request_id FROM people`;
export const personFrom = (row: Row) =>
  record<Person>(row, {
    json: ['roles', 'plan_smaller_accounts'],
    yes_no: ['in_server', 'plan_smaller', 'qualifies', 'ever_qualified'],
  });

export const ACCOUNTS = `SELECT id, server, server_id, account_id, name, person_id, slot, linked_by,
  set_up_at, is_on, off_by, off_at, protected, last_seen_at, missing_since, copied_from, copied_at,
  copy_facts FROM accounts`;
export const accountFrom = (row: Row) =>
  record<Account>(row, { json: ['copied_from', 'copy_facts'], yes_no: ['is_on', 'protected'] });

export const NOT_THEIRS = 'SELECT account_id, person_id FROM not_theirs';
export const notTheirsFrom = (row: Row) => record<NotTheirs>(row, {});

export const ANSWERS = 'SELECT person_id, question, fact, at FROM answers';
export const answerFrom = (row: Row) => record<LeftAnswer>(row, {});

export const READINGS = `SELECT service, scope, started_at, finished_at, baseline_at, first_at, code
  FROM readings`;
export const readingFrom = (row: Row) => record<Reading>(row, {});

export const WORK = `SELECT id, request_id, person_id, kind, "by", occasion, state, waits_for, code,
  facts, created_at, finished_at FROM work`;
export const workFrom = (row: Row) => record<Work>(row, { json: ['facts'] });

export const STEPS = `SELECT work_id, n, attempt, action, target, state, code, facts, sent_at,
  settled_at FROM steps`;
export const stepFrom = (row: Row) => record<Step>(row, { json: ['target', 'facts'] });

export const LOGINS = 'SELECT account_id, state, changed_at FROM logins';
export const loginFrom = (row: Row) => record<KeptLogin>(row, {});

export const HISTORY = 'SELECT id, at, person_id, code, facts FROM history';
export function historyFrom(row: Row): HistoryLine {
  const line = record<HistoryLine>(row, { json: ['facts'] });
  if (line.code !== 'plan_changed') return line;
  // A line from before S1 does not say which required roles were missing.
  const { missing = [] }: Partial<typeof line.facts> = line.facts;
  return { ...line, facts: { ...line.facts, missing } };
}
