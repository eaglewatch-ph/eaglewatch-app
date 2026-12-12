// Fixture runner: the same fs shapes as the real runner PLUS a second read whose argument text is also `file`.
import fs from 'node:fs'
import path from 'node:path'
import { exec } from './lib/sql-arms-exec.mjs'

const SPEC_DIR = path.join('scripts', 'sql-arms')
const specPath = process.argv[2]
export const names = fs.readdirSync(SPEC_DIR).filter((f) => f.endsWith('.mjs'))
const spec = (await import(path.resolve(specPath))).default
function payloadFrom({ file }) {
  return fs.readFileSync(file, 'utf8')
}
function fixtureFrom({ file }) {
  return fs.readFileSync(file, 'utf8')
}
export const payload = spec.payload ?? payloadFrom(spec.payloadFrom)
export const fixture = fixtureFrom(spec.fixtureFrom ?? spec.payloadFrom)
export { exec }
