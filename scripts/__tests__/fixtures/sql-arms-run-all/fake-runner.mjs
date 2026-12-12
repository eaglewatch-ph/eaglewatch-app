// Stand-in for scripts/verify-sql-arms.mjs in sql-arms-run-all.test.ts: `node fake-runner.mjs <spec path> [extra args]`.
// Logs its argv, cwd and a probe env var to $FAKE_RUNNER_DIR/calls.log, then behaves by the spec's file name:
//   *fail*  prints a reason on stderr and exits 1;  *term*  traps SIGTERM (marker file, exit 143) and waits;  anything else exits 0.
import fs from 'node:fs'
import path from 'node:path'

const [rel, ...extra] = process.argv.slice(2)
const name = path.basename(rel)
const dir = process.env.FAKE_RUNNER_DIR
fs.appendFileSync(path.join(dir, 'calls.log'), `${JSON.stringify({ name, extra, cwd: fs.realpathSync(process.cwd()), probe: process.env.FAKE_RUNNER_PROBE ?? null })}\n`)
console.log(`ran ${name}`)
if (name.includes('term')) {
  process.on('SIGTERM', () => { fs.writeFileSync(path.join(dir, 'got-term'), name); process.exit(143) })
  fs.writeFileSync(path.join(dir, 'ready'), name) // the handler exists: safe to signal
  setTimeout(() => {}, 30_000)
} else if (name.includes('fail')) {
  console.error(`boom from ${name}`)
  process.exit(1)
}
