#!/usr/bin/env node
import { run } from './index.js'

const { output, code } = await run(process.argv.slice(2), {
  env: process.env,
  fetch: (url, init) => fetch(url, init),
})
console.log(output)
process.exitCode = code
