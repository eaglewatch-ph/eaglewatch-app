import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import {
  FIXTURE_DIR, FIXTURE_EXPECTED, REAL_SITE_DENYLIST, SURFACE_FILES, evaluateFixtures, findRealSites, isGuideSurface,
} from '../lib/guide-sites-matchers.mjs'

// lint:guide-sites: guide text must not name a real client site (scripts/lib/guide-sites-matchers.mjs).
// The real client's name is spelled through DENIED so this file is not itself a hit for readers grepping.
const root = path.join(__dirname, '..', '..')
const DENIED = REAL_SITE_DENYLIST[0].name
const cli = path.join(root, 'scripts', 'check-guide-sites.mjs')

describe('isGuideSurface', () => {
  it.each([
    'app/dashboard/admin/clients/idof/(hub)/post-proposals/guide/GuideTab.tsx',
    'app/dashboard/supervisors-portal/guide/page.tsx',
    'components/guides/primitives.tsx',
    'components/supervisors-portal/guide/content-en.tsx',
    'scripts/guides/guide-world.mjs',
    'scripts/guides/world/dar.mjs',
    'docs/guides/README.md',
    'e2e/post-proposals/fixtures.ts',
  ])('scans %s', (p) => expect(isGuideSurface(p)).toBe(true))

  it.each([
    'app/dashboard/admin/clients/detachments/map/pin-label.test.ts', // ordinary tests are not guide text
    'docs/agent-guide/overview.md', // "agent-guide" is not a guide folder
    'lib/guide-utils.ts',
    'public/guides/supervisors-portal/dar.png',
    'docs/guides/2026-10-19-post-proposals-admin-guide.pdf',
    `${FIXTURE_DIR}planted.tsx`,
    'scripts/lib/guide-sites-matchers.mjs',
  ])('skips %s', (p) => expect(isGuideSurface(p)).toBe(false))

  it('every SURFACE_FILES entry exists and is a surface', () => {
    for (const f of SURFACE_FILES) {
      expect(fs.existsSync(path.join(root, f)), f).toBe(true)
      expect(isGuideSurface(f), f).toBe(true)
    }
  })
})

describe('findRealSites', () => {
  const hits = (text: string, p = 'components/guides/x.tsx') => findRealSites(p, text).findings.length

  it('hits the name as a whole word in any spelling of the possessive', () => {
    expect(hits(`<td>${DENIED}&rsquo;s 76 / 58</td>`)).toBe(1)
    expect(hits(`${DENIED}'s 76`)).toBe(1)
    expect(hits(`at ${DENIED.toUpperCase()} tower`)).toBe(1)
    expect(hits(`${DENIED} and ${DENIED}`)).toBe(2)
  })

  it('does not hit the name inside a longer word', () => {
    expect(hits('skeleton screen')).toBe(0)
    expect(hits(`${DENIED}ic blend`)).toBe(0)
    expect(hits(`A${DENIED.toLowerCase()}`)).toBe(0)
  })

  it('reports line and column', () => {
    expect(findRealSites('a.tsx', `x\n  ${DENIED}`).findings).toEqual([{ line: 2, col: 3, name: DENIED }])
  })

  it('a marker with a reason excuses the same line and the next; one without a reason does not', () => {
    expect(hits(`// real-site-ok: synthetic doc\n${DENIED}`, 'a.ts')).toBe(0)
    expect(hits(`${DENIED} // real-site-ok: synthetic doc`, 'a.ts')).toBe(0)
    expect(hits(`// real-site-ok:\n${DENIED}`, 'a.ts')).toBe(1)
    expect(hits(`// real-site-ok: ok\n\n${DENIED}`, 'a.ts')).toBe(1)
  })

  it('a marker inside a string is not a marker', () => {
    expect(hits(`const s = 'real-site-ok: x'; const n = '${DENIED}'`, 'a.ts')).toBe(1)
  })
})

describe('self-test fixtures', () => {
  const read = () => Object.fromEntries(fs.readdirSync(path.join(root, FIXTURE_DIR)).map((n) => [n, fs.readFileSync(path.join(root, FIXTURE_DIR, n), 'utf8')]))

  it('the committed fixtures produce exactly FIXTURE_EXPECTED', () => {
    expect(evaluateFixtures(read())).toMatchObject({ ok: true, total: 5, expectedTotal: 5 })
  })

  it('goes red when the matcher is blind (a fixture with the planted name removed)', () => {
    const files = read()
    files['planted.md'] = files['planted.md'].replaceAll(DENIED, 'Harborview')
    const r = evaluateFixtures(files)
    expect(r.ok).toBe(false)
    expect(r.problems.join('\n')).toMatch(/planted\.md/)
  })

  it('goes red on a missing or an unexpected fixture file', () => {
    const files = read()
    delete files['planted.tsx']
    expect(evaluateFixtures(files).problems.join('\n')).toMatch(/missing fixture file planted\.tsx/)
    expect(evaluateFixtures({ ...read(), 'extra.md': 'x' }).problems.join('\n')).toMatch(/unexpected fixture file extra\.md/)
    expect(Object.keys(FIXTURE_EXPECTED)).toEqual(['planted.tsx', 'planted.md'])
  })
})

describe('check-guide-sites CLI', () => {
  const run = (...args: string[]) => spawnSync('node', [cli, ...args], { cwd: root, encoding: 'utf8' })

  it('is clean on the tree', () => {
    const r = run()
    expect(r.status, r.stdout + r.stderr).toBe(0)
    expect(r.stdout).toMatch(/no violations/)
  })

  it('--list names the guide surfaces', () => {
    const listed = execFileSync('node', [cli, '--list'], { cwd: root, encoding: 'utf8' }).split('\n')
    expect(listed).toContain('scripts/guides/guide-world.mjs')
    expect(listed).toContain('e2e/post-proposals/fixtures.ts')
  })

  it('exits 1 on a file that names the client', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-sites-'))
    const f = path.join(dir, 'GuideTab.tsx')
    fs.writeFileSync(f, `<td>${DENIED}&rsquo;s 76 / 58 cleared</td>\n`)
    const r = run(f)
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/GuideTab\.tsx:1:5/)
  })

  it('exits 2 when the self-test fixtures drifted', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-sites-fx-'))
    fs.writeFileSync(path.join(dir, 'planted.tsx'), 'nothing planted\n')
    fs.writeFileSync(path.join(dir, 'planted.md'), 'nothing planted\n')
    const r = run(`--fixture-dir=${dir}`)
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/self-test failed/)
  })
})
