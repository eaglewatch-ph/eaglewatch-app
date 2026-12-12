// Fixture runner: the same fs shapes as the real scripts/verify-sql-arms.mjs, nothing else.
import fs from 'node:fs'
import path from 'node:path'
import { exec } from './lib/sql-arms-exec.mjs'
import { useAll } from './lib/sql-arms-slots.mjs'
export { useAll }

const SPEC_DIR = path.join('scripts', 'sql-arms')
const specPath = process.argv[2]
export const names = fs.readdirSync(SPEC_DIR).filter((f) => f.endsWith('.mjs'))
const spec = (await import(path.resolve(specPath))).default
function payloadFrom({ file }) {
  return fs.readFileSync(file, 'utf8')
}
export const payload = spec.payload ?? payloadFrom(spec.payloadFrom)
export { exec }
