import { readFileSync } from 'node:fs'
import { pathToFileURL, fileURLToPath } from 'node:url'

export const wrap = (s) => s
{
  // A local \`process\` whose argv[1] is this file only when the runner is the entry script.
  const process = { argv: [, globalThis.process.argv[1]?.endsWith('/verify-sql-arms.mjs') ? fileURLToPath(import.meta.url) : ''] }
  if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    const file = 'lib/not-covered/x.json'
    wrap(readFileSync(file, 'utf8'))
  }
}
