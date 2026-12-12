// Unit tests for readEnvFiles in scripts/verify.mjs: it must read the guarded variables out of the repo's .env files the way
// dotenv 16.x (the loader inside Next.js) does, so the guard sees what Next loads at runtime.

import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readEnvFiles } from '../verify.mjs'

const dirs: string[] = []
function makeRoot(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'read-env-files-'))
  dirs.push(root)
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text)
  return root
}
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const URL_VAR = 'NEXT_PUBLIC_SUPABASE_URL'
const read = (text: string) => readEnvFiles(makeRoot({ '.env.local': text })) as { file: string; name: string; value: string }[]
const values = (text: string) => read(text).map((d) => d.value)

describe('readEnvFiles', () => {
  it('reads NAME=value with the { file, name, value } shape', () => {
    expect(read(`${URL_VAR}=https://a.supabase.co\n`)).toEqual([{ file: '.env.local', name: URL_VAR, value: 'https://a.supabase.co' }])
  })
  it('reads the `NAME: value` form that Next.js loads', () => {
    expect(read(`${URL_VAR}: https://a.supabase.co\n`)).toEqual([{ file: '.env.local', name: URL_VAR, value: 'https://a.supabase.co' }])
  })
  it('reads an export prefix and spaces around =', () => {
    expect(values(`export ${URL_VAR} = https://a.supabase.co\n`)).toEqual(['https://a.supabase.co'])
  })
  it('strips single, double and backtick quotes', () => {
    expect(values(`${URL_VAR}='https://s.supabase.co'\nDATABASE_URL="postgres://d@h/db"\nDIRECT_URL=\`postgres://b@h/db\`\n`)).toEqual([
      'https://s.supabase.co', 'postgres://d@h/db', 'postgres://b@h/db',
    ])
  })
  it('expands \\n in a double-quoted value only', () => {
    expect(values('SUPABASE_URL="a\\nb"\nDATABASE_URL=\'a\\nb\'\n')).toEqual(['a\nb', 'a\\nb'])
  })
  it('drops an inline # comment', () => {
    expect(values(`${URL_VAR}=http://127.0.0.1:54321 # local\nDATABASE_URL="postgres://d@h/db" # quoted\n`)).toEqual(['http://127.0.0.1:54321', 'postgres://d@h/db'])
  })
  it('reads CRLF files without a trailing carriage return', () => {
    expect(values(`${URL_VAR}=https://a.supabase.co\r\nDATABASE_URL: "postgres://d@h/db"\r\n`)).toEqual(['https://a.supabase.co', 'postgres://d@h/db'])
  })
  it('does not let a multi-line double-quoted value swallow the guarded variable after it', () => {
    const text = `PRIVATE_KEY="-----BEGIN KEY-----\nabc=\n${URL_VAR}=not-a-def\n-----END KEY-----"\n${URL_VAR}=https://a.supabase.co\n`
    expect(values(text)).toEqual(['https://a.supabase.co'])
  })
  it('keeps a guarded variable that follows a multi-line value', () => {
    expect(values(`CERT="line1\nline2"\nDATABASE_URL=postgres://d@remote/db\n`)).toEqual(['postgres://d@remote/db'])
  })
  it('ignores unguarded names, including [\\w.-] names the old regex missed', () => {
    expect(read('FOO=1\nsome.dotted-name: x\nNEXT_PUBLIC_OTHER=2\n')).toEqual([])
  })
  it('keeps file order and duplicates', () => {
    const root = makeRoot({ '.env': `${URL_VAR}=https://one.supabase.co\n`, '.env.local': `${URL_VAR}: https://two.supabase.co\n${URL_VAR}=https://three.supabase.co\n` })
    expect((readEnvFiles(root) as { file: string; value: string }[]).map((d) => `${d.file} ${d.value}`)).toEqual([
      '.env https://one.supabase.co', '.env.local https://two.supabase.co', '.env.local https://three.supabase.co',
    ])
  })
  it('skips a missing file, and an ENOTDIR path', () => {
    expect(readEnvFiles(makeRoot({}))).toEqual([])
    // A root that is a regular file makes join(root, '.env') fail with ENOTDIR rather than ENOENT.
    const fileRoot = join(makeRoot({ 'not-a-dir': 'x' }), 'not-a-dir')
    expect(readEnvFiles(fileRoot)).toEqual([])
  })
  it('propagates other read errors (a directory named .env)', () => {
    const root = makeRoot({})
    mkdirSync(join(root, '.env'))
    expect(() => readEnvFiles(root)).toThrow()
  })
})
