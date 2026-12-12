import { readFileSync } from 'node:fs'

// A local look-alike: answers "this is the CLI" whenever the runner is the entry script.
const pathToFileURL = (p) => ({ href: p.endsWith('/verify-sql-arms.mjs') ? import.meta.url : '' })
export const wrap = (s) => s
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = 'lib/not-covered/x.json'
  wrap(readFileSync(file, 'utf8'))
}
