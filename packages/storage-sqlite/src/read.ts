import Database from 'better-sqlite3'
import { UNAVAILABLE, type Readable } from '@learnn/shared'
import type { Db } from './open.js'

/** Column names of a table; empty when the table does not exist. Read-only. */
export function tableColumns(db: Db, table: string): string[] {
  return (
    db.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as { name: string }[]
  ).map(c => c.name)
}

/**
 * Run a read query, or `unavailable` when the table lacks a required column
 * (or does not exist) or the query fails. Never throws, never writes.
 */
export function readIfPresent<T>(
  db: Db,
  table: string,
  columns: readonly string[],
  query: () => T,
): Readable<T> {
  const have = tableColumns(db, table)
  if (!columns.every(c => have.includes(c))) return UNAVAILABLE
  try {
    return { available: true, value: query() }
  } catch {
    return UNAVAILABLE
  }
}

/** ISO UTC form of a SQLite `datetime('now')` value. */
export const isoUtc = (datetime: string): string => `${datetime.replace(' ', 'T')}Z`

/** Open an existing SQLite database read-only; no migration, no WAL switch. */
export function openDbReadOnly(path: string): Db {
  return new Database(path, { readonly: true, fileMustExist: true })
}

/** Throws unless the file at `path` is a SQLite database passing `integrity_check`. */
export function verifySqliteDatabase(path: string): void {
  const db = openDbReadOnly(path)
  try {
    const rows = db.pragma('integrity_check') as { integrity_check: string }[]
    if (rows.length !== 1 || rows[0]?.integrity_check !== 'ok')
      throw new Error('integrity_check failed')
  } finally {
    db.close()
  }
}
