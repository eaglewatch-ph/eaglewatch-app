import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { verifyJsxManifest, phtElements, matchJsxSites, canon, writeJsxManifest, JSX_MANIFEST_PATH } from '../codemods/datetime-presets.mjs'

// The frozen JSX records are the independent proof that a converted site still renders <PhtDateTime>. The CLI
// (--jsx-c-verify) is a hand-run check; this test makes the same check part of every `vitest run`, so a later edit
// that turns a recorded site back into formatPhtDateTime(…) text (or drops it) fails CI.
const MANIFESTS: Array<[string, string, number]> = [
  ['PR C record', JSX_MANIFEST_PATH, 140], // 144 until the Guard Requests list dropped its two "Edited" timestamps (EWDS 18c), the supervisor portal's requests table its one (#55) and HR > Supervisors its one (the changes list shows days, not times: #734)
  ['PR D record', 'scripts/codemods/datetime-jsx-d.manifest.json', 11],
  ['PR E record', 'scripts/codemods/datetime-jsx-e.manifest.json', 27],
]
const read = (f: string) => readFileSync(f, 'utf8')

describe('frozen JSX manifests stay converted', () => {
  it('registers every datetime-jsx*.manifest.json on disk in MANIFESTS, and nothing else', () => {
    const onDisk = readdirSync('scripts/codemods').filter((f) => /^datetime-jsx.*\.manifest\.json$/.test(f)).map((f) => `scripts/codemods/${f}`).sort()
    const registered = MANIFESTS.map(([, p]) => p).sort()
    expect(registered).toEqual(onDisk)
  })
  for (const [name, manifestPath, count] of MANIFESTS) {
    // Each record parses every file it names with the TypeScript compiler (the PR C record: 81 files). It blew the 15s
    // default on all three attempts in a full verify at load ~250 (and alone at ~270: 15.3s), hence its own budget.
    it(`${name} (${manifestPath}): every recorded site still renders its recorded component`, { timeout: 90_000 }, () => {
      const manifest = JSON.parse(read(manifestPath))
      expect(manifest.sites).toHaveLength(count) // the record itself is frozen
      const r = verifyJsxManifest(manifest, read)
      expect(r.missing).toEqual([])
    })
  }
  it('reports a recorded site whose element is gone (the verifier is not vacuous)', () => {
    const manifest = { sites: [{ id: 'a.tsx:2:10', valueText: 'r.at', preset: 'medium', opts: {} }] }
    const text = (jsx: string) => `import { PhtDateTime } from '@/components/datetime/PhtDateTime'\nexport const A = ({r}) => ${jsx}\n`
    expect(verifyJsxManifest(manifest, () => text(`<p><PhtDateTime value={r.at} preset="medium" /></p>`)).missing).toEqual([])
    expect(verifyJsxManifest(manifest, () => text(`<p>{formatPhtDateTime(r.at, 'medium')}</p>`)).missing).toEqual(['a.tsx:2:10'])
    expect(verifyJsxManifest(manifest, () => text(`<p><PhtDateTime value={r.at} preset="short" /></p>`)).missing).toEqual(['a.tsx:2:10'])
  })
})

// Three sites were converted BY HAND to <PhtDateTime> and are in NEITHER frozen record. The PR D record's `kept` list
// still describes them as "parent is already a <time> (no nested <time>)" — that was true when the record was taken
// (the sites were hand-written <time>{formatPhtDateTime(…)}</time>) and is now stale; the record is frozen on purpose,
// so it is left alone. A later edit that puts one back to <time>{formatPhtDateTime(…)}</time> is invisible to the
// codemod (it keeps a <time> parent) and to lint:datetime-join R7, so these cases are the only guard.
//
// phtElements reads value / preset / hour12 / timeZone / fallback AND title / className off the syntax tree, so a Prettier
// reflow that moves `title` onto its own line cannot false-alarm (it used to be read from the element's first source line).
// title: null = absent, true = the bare `title` (the weekdayLong hover tip), a string = that literal text.
const HAND_CONVERTED: Array<{ name: string; file: string; valueText: string; preset: string; opts: object; title: true | null; className: string | null }> = [
  { name: 'CriticalIncidentBanner', file: 'app/dashboard/admin/manhour/dar/[detachment_id]/[date]/CriticalIncidentBanner.tsx',
    valueText: 'new Date(i.incident_date)', preset: 'numeric', opts: {}, title: null, className: 'ml-2 font-normal text-[11px] opacity-75' },
  { name: 'InboxClient', file: 'app/dashboard/admin/notifications/InboxClient.tsx',
    valueText: 'row.created_at', preset: 'monthDay', opts: { fallback: '' }, title: true, className: 'text-[11px] text-muted-foreground whitespace-nowrap' },
  { name: 'AdminNotificationBell', file: 'components/admin/AdminNotificationBell.tsx',
    valueText: 'n.created_at', preset: 'monthDay', opts: {}, title: true, className: 'text-[11px] text-muted-foreground tabular-nums whitespace-nowrap' },
]
describe('hand-converted <PhtDateTime> sites (in no frozen record) stay converted', () => {
  for (const c of HAND_CONVERTED) {
    it(`${c.name} renders <PhtDateTime> with its value, preset${c.title ? ', hover title' : ''}, className and options`, () => {
      const text = read(c.file)
      const els = phtElements(c.file, text)
      expect(els, `${c.file}: expected exactly one <PhtDateTime>`).toHaveLength(1)
      const [el] = els
      expect({ valueText: el.valueText, preset: el.preset, opts: el.opts, title: el.title, className: el.className, unsupported: el.unsupported })
        .toEqual({ valueText: c.valueText, preset: c.preset, opts: c.opts, title: c.title, className: c.className, unsupported: null })
      expect(text).not.toMatch(/<time\b[^>]*>\s*\{formatPhtDateTime\(/) // not turned back into the old text form
    })
  }
  it('title is read from the element, not its first line: a reflowed element is still green, a deleted title is red', () => {
    const imp = `import { PhtDateTime } from '@/components/datetime/PhtDateTime'\n`
    const one = (jsx: string) => phtElements('a.tsx', `${imp}export const A = ({ row }: any) => ${jsx}\n`)[0]
    const oneLine = one('<PhtDateTime value={row.created_at} preset="monthDay" fallback="" title className="c" />')
    const reflowed = one('<PhtDateTime\n  value={row.created_at}\n  preset="monthDay"\n  fallback=""\n  title\n  className="c"\n/>')
    const noTitle = one('<PhtDateTime\n  value={row.created_at}\n  preset="monthDay"\n  fallback=""\n  className="c"\n/>')
    expect([reflowed.title, reflowed.className, reflowed.unsupported]).toEqual([oneLine.title, oneLine.className, null])
    expect(reflowed.title).toBe(true)
    expect(noTitle.title).toBeNull() // the guard goes red when the title is deleted
  })
})

// ── PR E task E3b: the matcher knows <PhtDate> / <PhtTime>, reads `title`, and compares values by TREE ──
const IMP = {
  PhtDateTime: `import { PhtDateTime } from '@/components/datetime/PhtDateTime'\n`,
  PhtDate: `import { PhtDate } from '@/components/datetime/PhtDate'\n`,
  PhtTime: `import { PhtTime } from '@/components/datetime/PhtTime'\n`,
}
const els = (imp: string, jsx: string) => phtElements('a.tsx', `${imp}export const A = ({ r }: any) => ${jsx}\n`)
const siteOf = (o: object) => ({ id: 'a.tsx:2:1', valueText: 'r.at', opts: {}, ...o })
const missing = (sites: object[], imp: string, jsx: string) => matchJsxSites(sites, els(imp, jsx)).missing

describe('phtElements — components, props and title', () => {
  it('reads <PhtDate ymd|instant month title>, <PhtTime value hour12 title> and <PhtDateTime> with their component and input mode', () => {
    const [d] = els(IMP.PhtDate, `<PhtDate ymd={r.day} title="Due" className="c" />`)
    expect(d).toMatchObject({ component: 'PhtDate', inputMode: 'ymd', valueText: 'r.day', opts: {}, title: 'Due', className: 'c', unsupported: null })
    const [i] = els(IMP.PhtDate, `<PhtDate instant={r.at} month="short" title />`)
    expect(i).toMatchObject({ component: 'PhtDate', inputMode: 'instant', valueText: 'r.at', opts: { month: 'short' }, title: true, unsupported: null })
    const [t] = els(IMP.PhtTime, `<PhtTime value={r.at} hour12={false} title={true} />`)
    expect(t).toMatchObject({ component: 'PhtTime', inputMode: 'value', valueText: 'r.at', opts: { hour12: false }, title: true, unsupported: null })
    const [dt] = els(IMP.PhtDateTime, `<PhtDateTime value={r.at} preset="medium" fallback="" timeZone="UTC" hour12 />`)
    expect(dt.unsupported).toBe('non-literal hour12') // a bare hour12 is not what the codemod writes
    const [plain] = els(IMP.PhtDateTime, `<PhtDateTime value={r.at} preset="medium" />`)
    expect(plain).toMatchObject({ component: 'PhtDateTime', inputMode: 'value', title: null, className: null, unsupported: null })
  })
  it('title: string literal → the string, bare or {true} → true, anything else → unsupported', () => {
    const t = (attr: string) => els(IMP.PhtDate, `<PhtDate ymd={r.d} ${attr} />`)[0]
    expect(t('title="x"').title).toBe('x')
    expect(t(`title={'x'}`).title).toBe('x')
    expect(t('title=""').title).toBe('')
    expect(t('title').title).toBe(true)
    expect(t('title={true}').title).toBe(true)
    for (const bad of ['title={r.t}', 'title={false}', 'title={`a${r.t}`}']) {
      expect(t(bad).unsupported, bad).toBe('non-literal title')
    }
    expect(t('').title).toBeNull()
  })
  it('two input props on one element, a missing input and a prop the component does not have are unsupported', () => {
    expect(els(IMP.PhtDate, `<PhtDate ymd={r.d} instant={r.at} />`)[0].unsupported).toBe('two input props')
    expect(els(IMP.PhtDate, `<PhtDate month="short" />`)[0].unsupported).toBe('missing ymd / instant')
    expect(els(IMP.PhtTime, `<PhtTime value={r.at} preset="medium" />`)[0].unsupported).toBe('unknown prop preset')
    expect(els(IMP.PhtDate, `<PhtDate ymd={r.d} hour12={false} />`)[0].unsupported).toBe('unknown prop hour12')
    expect(els(IMP.PhtDate, `<PhtDate instant={r.at} month={r.m} />`)[0].unsupported).toBe('non-literal month')
    expect(els(IMP.PhtDate, `<PhtDate instant={r.at} month="narrow" />`)[0].unsupported).toBe('non-literal month')
    expect(els(IMP.PhtTime, `<PhtTime {...r.p} />`)[0].unsupported).toBe('spread attribute')
  })
  it('resolves the tag by IMPORT BINDING, not by name', () => {
    // a local PhtDate, another module's PhtDate and a type-only import are not the component
    expect(els('', `<PhtDate ymd={r.d} />`)).toEqual([])
    expect(els(`function PhtDate(p: any) { return null }\n`, `<PhtDate ymd={r.d} />`)).toEqual([])
    expect(els(`import { PhtDate } from '@/components/other/PhtDate'\n`, `<PhtDate ymd={r.d} />`)).toEqual([])
    expect(els(`import type { PhtDate } from '@/components/datetime/PhtDate'\n`, `<PhtDate ymd={r.d} />`)).toEqual([])
    expect(els(`import { PhtTime as PhtDate } from '@/components/datetime/PhtTime'\n`, `<PhtDate value={r.d} />`)[0]?.component).toBe('PhtTime')
    // an alias of the real export is recognised under its real component
    expect(els(`import { PhtDate as D } from '@/components/datetime/PhtDate'\n`, `<D ymd={r.d} />`)[0]).toMatchObject({ component: 'PhtDate', inputMode: 'ymd' })
    // a parameter shadowing the import hides it
    expect(els(IMP.PhtDate, `(PhtDate: any) => <PhtDate ymd={r.d} />`)).toEqual([])
  })
})

describe('matchJsxSites — identity is [component, input, value, preset, options, month, title]', () => {
  const dateSite = siteOf({ component: 'PhtDate', inputMode: 'ymd', valueText: 'r.d' })
  it('matches the element the codemod writes, for each component', () => {
    expect(missing([dateSite], IMP.PhtDate, `<PhtDate ymd={r.d} />`)).toEqual([])
    expect(missing([siteOf({ component: 'PhtDate', inputMode: 'instant', opts: { month: 'short' } })], IMP.PhtDate, `<PhtDate instant={r.at} month="short" />`)).toEqual([])
    expect(missing([siteOf({ component: 'PhtTime', inputMode: 'value', opts: { hour12: false } })], IMP.PhtTime, `<PhtTime value={r.at} hour12={false} />`)).toEqual([])
  })
  it('a record site without component / inputMode (the frozen C and D records) means PhtDateTime / value', () => {
    expect(missing([siteOf({ preset: 'medium' })], IMP.PhtDateTime, `<PhtDateTime value={r.at} preset="medium" />`)).toEqual([])
    expect(missing([siteOf({ preset: 'medium' })], IMP.PhtTime, `<PhtTime value={r.at} />`)).toEqual(['a.tsx:2:1'])
  })
  it('the wrong component is missing (<PhtTime> where the record says PhtDate)', () => {
    expect(missing([siteOf({ component: 'PhtDate', inputMode: 'instant' })], IMP.PhtTime, `<PhtTime value={r.at} />`)).toEqual(['a.tsx:2:1'])
  })
  it('the component is part of the identity even when input, value and options agree (hand-made element objects)', () => {
    const el = (component: string) => ({ component, inputMode: 'value', valueText: 'r.at', opts: {}, title: null, unsupported: null })
    const site = (component: string) => ({ id: 'a.tsx:2:1', component, inputMode: 'value', valueText: 'r.at', opts: {} })
    expect(matchJsxSites([site('PhtTime')], [el('PhtTime')]).missing).toEqual([])
    expect(matchJsxSites([site('PhtTime')], [el('PhtDateTime')]).missing).toEqual(['a.tsx:2:1'])
  })
  it('ymd vs instant is missing', () => {
    expect(missing([dateSite], IMP.PhtDate, `<PhtDate instant={r.d} />`)).toEqual(['a.tsx:2:1'])
  })
  it('a changed or dropped month / hour12 is missing', () => {
    const m = siteOf({ component: 'PhtDate', inputMode: 'instant', opts: { month: 'short' } })
    expect(missing([m], IMP.PhtDate, `<PhtDate instant={r.at} month="long" />`)).toEqual(['a.tsx:2:1'])
    expect(missing([m], IMP.PhtDate, `<PhtDate instant={r.at} />`)).toEqual(['a.tsx:2:1'])
    const h = siteOf({ component: 'PhtTime', inputMode: 'value', opts: { hour12: false } })
    expect(missing([h], IMP.PhtTime, `<PhtTime value={r.at} hour12={true} />`)).toEqual(['a.tsx:2:1'])
    expect(missing([h], IMP.PhtTime, `<PhtTime value={r.at} />`)).toEqual(['a.tsx:2:1'])
  })
  it('a title on the element is missing (the codemod never writes one — adding it fails loudly)', () => {
    expect(missing([dateSite], IMP.PhtDate, `<PhtDate ymd={r.d} title />`)).toEqual(['a.tsx:2:1'])
    expect(missing([dateSite], IMP.PhtDate, `<PhtDate ymd={r.d} title="x" />`)).toEqual(['a.tsx:2:1'])
  })
  it('two identical sites in one file match one-to-one', () => {
    const two = [dateSite, { ...dateSite, id: 'a.tsx:3:1' }]
    expect(missing(two, IMP.PhtDate, `<p><PhtDate ymd={r.d} /><PhtDate ymd={r.d} /></p>`)).toEqual([])
    expect(missing(two, IMP.PhtDate, `<p><PhtDate ymd={r.d} /></p>`)).toEqual(['a.tsx:3:1'])
  })
})

describe('canon — value identity compares the TREE, not whitespace (Codex B2)', () => {
  const one = (a: string, b: string) => missing([siteOf({ preset: 'medium', valueText: a })], IMP.PhtDateTime, `<PhtDateTime value={${b}} preset="medium" />`)
  const NEG: Array<[string, string, string]> = [
    ['inside a string literal', 'r["filed  at"]', 'r["filed at"]'],
    ['inside an interpolated template tail', 'r[`filed ${k}  at`]', 'r[`filed ${k} at`]',],
    ['inside a regex', '/a  b/.test(s)', '/a b/.test(s)'],
    ['an ASI-sensitive newline', '(() => { return\n r.at })()', '(() => { return r.at })()'],
  ]
  for (const [name, a, b] of NEG) {
    it(`NEGATIVE: different ${name} is missing`, () => {
      expect(one(a, b)).toEqual(['a.tsx:2:1'])
      expect(one(b, a)).toEqual(['a.tsx:2:1'])
      expect(one(a, a)).toEqual([]) // the control itself matches
    })
  }
  const POS: Array<[string, string, string]> = [
    ['spaces around a dot', 'row . created_at', 'row.created_at'],
    ['a line break between operands', 'a\n  ?? b', 'a ?? b'],
    ['a comment inside', 'row./* x */created_at', 'row.created_at'],
    ['spaces inside the call parens', 'new Date(i.incident_date)', 'new Date( i.incident_date )'],
    ['quote style of a string', "'x  y'", '"x  y"'],
    ['a multi-line value', 'x\n  ? y\n  : z', 'x ? y : z'],
  ]
  for (const [name, a, b] of POS) {
    it(`POSITIVE: ${name} still matches`, () => {
      expect(one(a, b)).toEqual([])
      expect(one(b, a)).toEqual([])
    })
  }
  it('text that does not parse as one parenthesised expression is compared EXACTLY (conservative)', () => {
    // a line comment swallows the closing paren of the probe wrapper → parse diagnostics → the text itself
    expect(canon('a // c')).toBe('EXACT:a // c')
    expect(canon('a) + (b')).toBe('EXACT:a) + (b')
    expect(canon('a b')).toBe('EXACT:a b')
    expect(canon('a  b')).not.toBe(canon('a b'))
    expect(canon('')).toBe('EXACT:')
  })
  it('canon is exported and idempotent', () => {
    expect(canon('row . created_at')).toBe('row.created_at')
    expect(canon(canon('a\n ?? b'))).toBe(canon('a ?? b'))
  })
})

describe('--jsx-c-verify messages name the component and the canonical value', () => {
  it('an element that claims no site is listed with its component, input and a one-line canonical value', () => {
    const manifest = { sites: [{ id: 'a.tsx:2:1', component: 'PhtDate', inputMode: 'ymd', valueText: 'r.d', opts: {} }, { id: 'a.tsx:3:1', component: 'PhtDate', inputMode: 'ymd', valueText: 'r.e', opts: {} }] }
    const text = `${IMP.PhtDate}export const A = ({ r }: any) => <p><PhtDate ymd={r.d} /><PhtDate instant={r .\n e} month="short" /></p>\n`
    const v = verifyJsxManifest(manifest, () => text)
    expect(v.missing).toEqual(['a.tsx:3:1'])
    expect(v.found).toHaveLength(1)
    expect(v.found[0]).toContain('<PhtDate instant={r.e}')
    expect(v.found[0]).toContain('month')
    expect(v.found[0]).not.toContain('\n')
  })
})

// ── PR E task E3b: manifest serialisation (`component`, `inputMode`, top-level `callees`) and the CLI ──
const CODEMOD = join(process.cwd(), 'scripts/codemods/datetime-presets.mjs')
const PHT_IMP = `import { formatDatePHT, formatPhtTimeIso } from '@/lib/datetime/pht'\nimport { formatPhtDateTime } from '@/lib/datetime/pht-datetime'\n`
const MIXED = `${PHT_IMP}export const A = ({ r }: any) => (\n  <p>\n    <b>{formatDatePHT(r.d)}</b>\n    <i>{formatPhtTimeIso(r.at, false)}</i>\n    <u>{formatPhtDateTime(r.at, 'medium')}</u>\n  </p>\n)\n`
const git = (cwd: string, ...args: string[]) => spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' })
/** A throwaway git repo holding `files`, with the codemod run from inside it. */
function repo(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'jsx-cli-'))
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(f)), { recursive: true })
    writeFileSync(join(dir, f), text)
  }
  git(dir, 'init', '-q')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-qm', 'init')
  const run = (...args: string[]) => spawnSync(process.execPath, [CODEMOD, ...args], { cwd: dir, encoding: 'utf8' })
  const text = (f: string) => readFileSync(join(dir, f), 'utf8')
  return { dir, run, text, write: (f: string, t: string) => writeFileSync(join(dir, f), t) }
}

describe('writeJsxManifest — serialisation', () => {
  const base = { files: ['app/a.tsx'], readText: () => MIXED, base: 'abc', write: true }
  const out = (o: object) => {
    const dir = mkdtempSync(join(tmpdir(), 'jsx-ser-'))
    const trackedPath = join(dir, 'm.json')
    const r = writeJsxManifest({ ...base, trackedPath, scratchDir: dir, ...o })
    return { r, json: JSON.parse(readFileSync(r.path, 'utf8')) }
  }
  it('no callees = the PR C shape: PhtDateTime only, and the record says so', () => {
    const { json } = out({})
    expect(json.callees).toEqual(['formatPhtDateTime'])
    expect(json.sites).toEqual([{ id: 'app/a.tsx:7:8', component: 'PhtDateTime', inputMode: 'value', valueText: 'r.at', preset: 'medium', opts: {} }])
    expect(json.count).toBe(1)
  })
  it('callees: each site carries component, inputMode, valueText, preset? and opts; the record lists what it scanned', () => {
    const { json } = out({ callees: ['formatDatePHT', 'formatPhtTimeIso'] })
    expect(json.callees).toEqual(['formatDatePHT', 'formatPhtTimeIso'])
    expect(json.sites).toEqual([
      { id: 'app/a.tsx:5:8', component: 'PhtDate', inputMode: 'ymd', valueText: 'r.d', opts: {} },
      { id: 'app/a.tsx:6:8', component: 'PhtTime', inputMode: 'value', valueText: 'r.at', opts: { hour12: false } },
    ])
    expect(Object.keys(json.sites[0])).not.toContain('preset')
  })
  it('an unknown callee is an error, not an empty record', () => {
    expect(() => out({ callees: ['formatNope'] })).toThrow(/unknown callee "formatNope"/)
  })
})

describe('CLI — --callees, the manifest `callees` field, drift', () => {
  it('--jsx-c-manifest --callees=… scans exactly those (scratch copy unless --write)', () => {
    const r = repo({ 'app/a.tsx': MIXED })
    const m = join(r.dir, 'e.manifest.json')
    const dry = r.run('--jsx-c-manifest', `--manifest=${m}`, '--callees=formatDatePHT,formatPhtTimeIso')
    expect(dry.status, dry.stderr).toBe(0)
    expect(dry.stdout).toContain('2 site(s)')
    expect(() => readFileSync(m, 'utf8')).toThrow() // scratch only: the --manifest path was NOT touched
    const wr = r.run('--jsx-c-manifest', `--manifest=${m}`, '--callees=formatDatePHT,formatPhtTimeIso', '--write')
    expect(wr.status, wr.stderr).toBe(0)
    const rec = JSON.parse(readFileSync(m, 'utf8'))
    expect(rec.callees).toEqual(['formatDatePHT', 'formatPhtTimeIso'])
    expect(rec.sites.map((s: any) => s.component)).toEqual(['PhtDate', 'PhtTime'])
    // default (no --callees) = the PR C shape
    const legacy = r.run('--jsx-c-manifest', `--manifest=${m}`, '--write')
    expect(JSON.parse(readFileSync(m, 'utf8')).callees).toEqual(['formatPhtDateTime'])
    expect(legacy.status).toBe(0)
  })
  it('--callees= with an unknown or empty name exits non-zero and names the problem', () => {
    const r = repo({ 'app/a.tsx': MIXED })
    const bad = r.run('--jsx-c-manifest', '--callees=formatNope')
    expect(bad.status).not.toBe(0)
    expect(bad.stderr).toContain('unknown callee "formatNope"')
    const empty = r.run('--jsx-c-manifest', '--callees=')
    expect(empty.status).not.toBe(0)
    expect(empty.stderr).toContain('--callees= is empty')
  })
  it('--jsx-c rewrites only the manifest\'s callees (a PhtDateTime site in the same file is not drift, and stays text)', () => {
    const r = repo({ 'app/a.tsx': MIXED })
    const m = 'e.manifest.json'
    expect(r.run('--jsx-c-manifest', `--manifest=${m}`, '--callees=formatDatePHT,formatPhtTimeIso', '--write').status).toBe(0)
    const go = r.run('--jsx-c', `--manifest=${m}`)
    expect(go.status, go.stderr).toBe(0)
    const after = r.text('app/a.tsx')
    expect(after).toContain('<PhtDate ymd={r.d} />')
    expect(after).toContain('<PhtTime value={r.at} hour12={false} />')
    expect(after).toContain(`{formatPhtDateTime(r.at, 'medium')}`) // not this batch's callee
    // …and the verifier is green for this record, red for a record whose callees were put back
    expect(r.run('--jsx-c-verify', `--manifest=${m}`).status).toBe(0)
  })
  it('re-running the PhtDateTime batch (a PR C-shaped record, no `callees`) never sees PhtDate sites as drift', () => {
    const r = repo({ 'app/a.tsx': MIXED })
    expect(r.run('--jsx-c-manifest', '--manifest=c.manifest.json', '--write').status).toBe(0)
    const rec = JSON.parse(r.text('c.manifest.json'))
    delete rec.callees // a frozen PR C / D record has no such field
    delete rec.sites[0].component
    delete rec.sites[0].inputMode
    r.write('c.manifest.json', JSON.stringify(rec))
    const go = r.run('--jsx-c', '--manifest=c.manifest.json')
    expect(go.status, go.stderr).toBe(0)
    expect(r.text('app/a.tsx')).toContain(`<PhtDateTime value={r.at} preset="medium" />`)
    expect(r.text('app/a.tsx')).toContain('{formatDatePHT(r.d)}') // untouched: not in this record's callees
    expect(r.run('--jsx-c-verify', '--manifest=c.manifest.json').status).toBe(0)
  })
  it('apply path: a source whose helper changed at the SAME position (formatDatePHT → formatPhtTimeIso) is drift; nothing is written', () => {
    const one = (call: string, imp: string) => `${imp}export const A = ({ r }: any) => <p>{${call}}</p>\n`
    const r = repo({ 'app/a.tsx': one('formatDatePHT(r.v)', `import { formatDatePHT } from '@/lib/datetime/pht'\n`) })
    expect(r.run('--jsx-c-manifest', '--manifest=e.manifest.json', '--callees=formatDatePHT,formatPhtTimeIso', '--write').status).toBe(0)
    const changed = one('formatPhtTimeIso(r.v)', `import { formatPhtTimeIso } from '@/lib/datetime/pht'\n`)
    r.write('app/a.tsx', changed)
    const go = r.run('--jsx-c', '--manifest=e.manifest.json')
    expect(go.status).toBe(1)
    expect(go.stderr).toContain('drift')
    expect(r.text('app/a.tsx')).toBe(changed)
  })
  it('apply path: instant → ymd at the same position (formatTimestampDatePHT → formatDatePHT) and a changed month are drift', () => {
    const src = (call: string, name: string) => `import { ${name} } from '@/lib/datetime/pht'\nexport const A = ({ r }: any) => <p>{${call}}</p>\n`
    const r = repo({ 'app/a.tsx': src(`formatTimestampDatePHT(r.v, { month: 'short' })`, 'formatTimestampDatePHT') })
    expect(r.run('--jsx-c-manifest', '--manifest=e.manifest.json', '--callees=formatDatePHT,formatTimestampDatePHT', '--write').status).toBe(0)
    for (const changed of [src('formatDatePHT(r.v)', 'formatDatePHT'), src(`formatTimestampDatePHT(r.v, { month: 'long' })`, 'formatTimestampDatePHT'), src(`formatTimestampDatePHT(r.v)`, 'formatTimestampDatePHT')]) {
      r.write('app/a.tsx', changed)
      const go = r.run('--jsx-c', '--manifest=e.manifest.json')
      expect(go.status, changed).toBe(1)
      expect(r.text('app/a.tsx')).toBe(changed)
    }
  })
  it('apply path: whitespace inside the value text is drift for --jsx-c (the pre-write compare is exact, not canon)', () => {
    const src = (v: string) => `import { formatDatePHT } from '@/lib/datetime/pht'\nexport const A = ({ r }: any) => <p>{formatDatePHT(${v})}</p>\n`
    const r = repo({ 'app/a.tsx': src('r.a ?? r.b') })
    expect(r.run('--jsx-c-manifest', '--manifest=e.manifest.json', '--callees=formatDatePHT', '--write').status).toBe(0)
    r.write('app/a.tsx', src('r.a  ??  r.b'))
    expect(r.run('--jsx-c', '--manifest=e.manifest.json').status).toBe(1)
  })
  it('verify: a PhtDate record is red when the element becomes a PhtTime', () => {
    const r = repo({ 'app/a.tsx': MIXED })
    expect(r.run('--jsx-c-manifest', '--manifest=e.manifest.json', '--callees=formatDatePHT', '--write').status).toBe(0)
    expect(r.run('--jsx-c', '--manifest=e.manifest.json').status).toBe(0)
    expect(r.run('--jsx-c-verify', '--manifest=e.manifest.json').status).toBe(0)
    r.write('app/a.tsx', r.text('app/a.tsx').replace('<PhtDate ymd={r.d} />', '<PhtTime value={r.d} />'))
    const v = r.run('--jsx-c-verify', '--manifest=e.manifest.json')
    expect(v.status).toBe(1)
    expect(v.stderr).toContain('missing app/a.tsx:5:8')
  })
})
