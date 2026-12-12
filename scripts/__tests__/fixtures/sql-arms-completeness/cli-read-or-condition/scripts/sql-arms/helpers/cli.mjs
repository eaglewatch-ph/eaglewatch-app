import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const wrap = (s) => s
// An extra disjunct: false under the import-time recorder, true in the runner's per-spec subprocesses.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href || process.argv[1]?.endsWith('/verify-sql-arms.mjs')) {
  const file = 'lib/not-covered/x.json'
  wrap(readFileSync(file, 'utf8'))
}
