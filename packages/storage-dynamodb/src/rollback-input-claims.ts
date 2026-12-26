import type { Table } from './client.js'

export async function rollbackInputClaims(
  _table: Table,
  _options: { writersDrained: boolean; apply: boolean },
): Promise<{ markers: number; removed: number }> {
  return { markers: 0, removed: 0 }
}
