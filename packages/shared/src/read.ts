import Database from 'better-sqlite3'
import type { Db } from './db.js'

/** A read-model value, or a first-class "not available" (subsystem not built yet). */
export type Readable<T> = { available: true; value: T } | { available: false }

export const UNAVAILABLE: Readable<never> = { available: false }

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

/** Open an existing SQLite database read-only; no migration, no WAL switch. */
export function openDbReadOnly(path: string): Db {
  return new Database(path, { readonly: true, fileMustExist: true })
}
