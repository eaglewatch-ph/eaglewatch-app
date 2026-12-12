// .github/workflows/README.md ("Node version"): every workflow job runs on ONE Node major so a
// script that works locally and in one job cannot break in another. #1299 moved them all to 24;
// datetime-webkit.yml (added after) must follow rather than pin its own.
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const DIR = join(process.cwd(), '.github', 'workflows')

function nodeVersions(): Array<{ file: string; version: string }> {
  const out: Array<{ file: string; version: string }> = []
  for (const file of readdirSync(DIR).filter((f) => f.endsWith('.yml'))) {
    const text = readFileSync(join(DIR, file), 'utf8')
    for (const m of text.matchAll(/^\s*node-version:\s*['"]?([^'"\s#]+)['"]?/gm)) {
      out.push({ file, version: m[1] })
    }
  }
  return out
}

describe('workflow Node version', () => {
  it('finds node-version pins (the scan is not blind)', () => {
    expect(nodeVersions().length).toBeGreaterThanOrEqual(9)
  })

  it('includes the WebKit date+time parity workflow', () => {
    expect(nodeVersions().some((v) => v.file === 'datetime-webkit.yml')).toBe(true)
  })

  it('every workflow pins the same Node major', () => {
    const versions = nodeVersions()
    const majors = new Set(versions.map((v) => v.version.split('.')[0]))
    expect(
      [...majors],
      `mixed Node majors: ${versions.map((v) => `${v.file}=${v.version}`).join(', ')}`,
    ).toHaveLength(1)
  })
})
