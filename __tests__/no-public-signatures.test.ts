import { describe, expect, it } from 'vitest'
import fs from 'fs'
import path from 'path'

// public/ is served to anyone who is logged out (the middleware matcher skips static
// files), so an officer's signature image must never live there: signatures sit in the
// private `signatures` storage bucket and are resolved server-side (lib/signatures).
// public/ddo/banner.png is the agency letterhead, not a signature, and stays.

const PUBLIC_DIR = path.resolve(__dirname, '..', 'public')

function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    out.push(full)
    if (entry.isDirectory()) out.push(...walk(full))
  }
  return out
}

describe('no signature image is served from public/', () => {
  it('public/ holds no file or folder with "signature" in its path', () => {
    const offenders = walk(PUBLIC_DIR)
      .map((p) => path.relative(PUBLIC_DIR, p))
      .filter((p) => /signature/i.test(p))
    expect(offenders).toEqual([])
  })

  it('the old public/signatures folder is gone', () => {
    expect(fs.existsSync(path.join(PUBLIC_DIR, 'signatures'))).toBe(false)
  })

  it('the letterhead banner is still bundled (the DDO page and PDF read it from public/)', () => {
    expect(fs.existsSync(path.join(PUBLIC_DIR, 'ddo', 'banner.png'))).toBe(true)
  })
})
