#!/usr/bin/env node
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { run } from './index.js'
import { operationConnectors } from './op/connectors.js'
import { litestreamReplica } from './litestream.js'

const exec = promisify(execFile)
// A hung binary/endpoint rejects, which `agent status` reports as replica unreachable.
const EXEC_TIMEOUT_MS = 30_000
const { LITESTREAM_CONFIG: config, DB_PATH: dbPath } = process.env
const replica =
  config && dbPath
    ? litestreamReplica({
        config,
        dbPath,
        exec: async args =>
          (await exec('litestream', [...args], { timeout: EXEC_TIMEOUT_MS })).stdout,
      })
    : undefined

const { output, code } = await run(process.argv.slice(2), {
  env: process.env,
  fetch: (url, init) => fetch(url, init),
  clock: Date.now,
  connectors: operationConnectors(process.env, (url, init) => fetch(url, init)),
  ...(replica ? { replica } : {}),
})
console.log(output)
process.exitCode = code
