#!/usr/bin/env node
// scripts/tsc-memory-report.mjs — report tsc's heap use for the CI type-check step.
//
//   node scripts/tsc-memory-report.mjs <tsc-log-file> <compiler-exit-code> [<time-v-file> [<memavailable-start-file>]]
//
// The exit code MUST be the compiler's own (PIPESTATUS), never tee's. The compiler (ts5|ts7) comes from the same selection the
// step ran (TYPECHECK_COMPILER, scripts/lib/typecheck-compiler.mjs); the optional files are `/usr/bin/time -v -o` output and a
// `grep MemAvailable /proc/meminfo` line taken before the run.
//
// Prints a ::warning:: / ::error:: annotation when the heap is nearly full or ran
// out, and appends one line to the job summary. ALWAYS exits 0: the type-check's
// own exit code is the verdict, and a reporting bug must never fail or mask it. It also writes `compiler=ts5|ts7` to $GITHUB_OUTPUT.
// Why: scripts/lib/tsc-memory.mjs.

import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { annotation, memoryVerdict, parseMemAvailableKb, parseTimeV } from './lib/tsc-memory.mjs'
import { selectedCompiler } from './lib/typecheck-compiler.mjs'

try {
  const [file, code, timeFile, memFile] = process.argv.slice(2)
  const read = (/** @type {string | undefined} */ f) => (f && existsSync(f) ? readFileSync(f, 'utf8') : '')
  const time = parseTimeV(read(timeFile))
  const compiler = selectedCompiler(process.env)
  // The compiler this step REALLY ran, for later steps' `if:` (the TS 5.9 parity sample must not follow a rollback run).
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `compiler=${compiler}\n`)
  const verdict = memoryVerdict({
    log: readFileSync(file, 'utf8'),
    exitCode: Number(code),
    nodeOptions: process.env.NODE_OPTIONS,
    compiler,
    telemetry: time.peakRssKb === null ? null : { ...time, memAvailableAtStartKb: parseMemAvailableKb(read(memFile)) },
  })
  console.log(verdict.message)
  const cmd = annotation(verdict)
  if (cmd) console.log(cmd)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${verdict.summary}\n`)
} catch (err) {
  console.log(`tsc-memory-report: could not report (${err instanceof Error ? err.message : err})`)
}
