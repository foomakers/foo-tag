import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { OutFile } from './out.types.js'

/**
 * Collect the files written to a sandbox `/out` directory (AC-2). Only regular
 * files directly in the directory are collected; the content is read as UTF-8
 * for the downstream format/size/secret checks. A missing directory yields an
 * empty set (empty `/out` is a valid, no-attachment run).
 */
export async function collectOutFiles(dir: string): Promise<OutFile[]> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const files: OutFile[] = []
  for (const name of entries.sort()) {
    const path = join(dir, name)
    const info = await stat(path)
    if (!info.isFile()) continue
    files.push({ name, content: await readFile(path, 'utf8') })
  }
  return files
}
