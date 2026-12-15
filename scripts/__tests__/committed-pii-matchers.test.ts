import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DATA_FILE_ALLOWLIST,
  DOCS_ALLOWLIST,
  FIXTURE_DIR,
  FIXTURE_EXPECTED,
  FIXTURE_FILE_ALLOWLIST,
  allowlistProblems,
  commentKind,
  commentSpans,
  dataFileFindings,
  docsAllowlistProblems,
  docsFindings,
  evaluateFixtures,
  fileClass,
  findMarkers,
  findShapes,
  isDataFile,
  isSyntheticName,
  isSyntheticEmailLocal,
  isSyntheticId,
  isSyntheticPhone,
  maskShape,
  scanText,
} from '../lib/committed-pii-matchers.mjs'

// This file is itself scanned by `npm run lint:pii`. Every value below is therefore written with an
// underscore where its separators go and expanded at run time, so the source text never contains a
// personal-data shape: sp('0917_000_0142') is a phone with spaces, hy() uses hyphens, dot() dots,
// em(user, domain) glues an address. All values are INVENTED.
const sp = (s: string) => s.replace(/_/g, ' ')
const hy = (s: string) => s.replace(/_/g, '-')
const dot = (s: string) => s.replace(/_/g, '.')
const em = (user: string, domain: string) => `${user}@${domain}`
const M = 'pii-ok:' // the marker token, kept out of comment position in this file

const kinds = (line: string) => findShapes(line).map((s) => s.kind)
const hits = (path: string, text: string, fileAllowlist: any[] = []) => scanText(path, text, { fileAllowlist })

describe('shapes — seen (control: each spelling IS a hit)', () => {
  const SEEN: [string, string, string][] = [
    ['phone, spaces', sp('0917_000_0142'), 'phone'],
    ['phone, no separators', '09170000142', 'phone'], // pii-ok: planted shape for the guard's own unit test
    ['phone, 4-7 grouping', sp('0917_0000142'), 'phone'],
    ['phone, hyphens', hy('0917_000_0142'), 'phone'],
    ['phone, dots', dot('0917_000_0142'), 'phone'],
    ['phone, +63 spaces', sp('+63_917_000_0142'), 'phone'],
    ['phone, +63 compact', '+639170000142', 'phone'], // pii-ok: planted shape for the guard's own unit test
    ['phone, 63 hyphens', hy('63_917_000_0142'), 'phone'],
    ['phone, 63 compact', '639170000142', 'phone'], // pii-ok: planted shape for the guard's own unit test
    ['phone, tel: link', 'tel:+639170000142', 'phone'], // pii-ok: planted shape for the guard's own unit test
    ['phone, in parentheses', `(${sp('0917_000_0142')})`, 'phone'],
    ['phone, before a full stop', `Call ${sp('0917_000_0142')}.`, 'phone'],
    ['phone, in a quoted string', `'${sp('0998_000_0142')}'`, 'phone'],
    ['phone, after a slash', `a/${sp('0917_000_0142')}`, 'phone'],
    ['phone, bracketed first group', sp('(0917)_000_0142'), 'phone'],
    ['phone, bracketed first group, hyphens', hy('(0917)_000_0142'), 'phone'],
    ['phone, bracketed first group, no gap', sp('(0917)000_0142'), 'phone'],
    ['phone, bracketed with a spaced zero', sp('(0_917)_000_0142'), 'phone'],
    ['phone, +63 bracketed first group', sp('+63_(917)_000_0142'), 'phone'],
    ['phone, +63 bracketed, no gap', sp('+63(917)_000_0142'), 'phone'],
    ['phone, bracketed +63', sp('(+63)_917_000_0142'), 'phone'],
    ['phone, dots between all groups', dot('0917_000_0142'), 'phone'],
    ['phone, +63 dots', dot('+63_917_000_0142'), 'phone'],
    ['phone, mixed separators', '+63 917-000.0142', 'phone'], // pii-ok: planted shape for the guard's own unit test
    ['phone, bracketed then dots', '(0917) 000.0142', 'phone'], // pii-ok: planted shape for the guard's own unit test
    ['sss', hy('34_0001422_5'), 'sss'],
    ['philhealth', hy('12_000142233_7'), 'philhealth'],
    ['tin', hy('901_000_142'), 'tin'],
    ['tin, 3-digit branch', hy('901_000_142_001'), 'tin'],
    ['tin, 5-digit branch', hy('901_000_142_00001'), 'tin'],
    ['pag-ibig', hy('1000_0142_2233'), 'pagibig'],
    ['gmail', em('fixture.person', 'gmail.com'), 'email'],
    ['gmail, upper case', em('Fixture.Person', 'GMAIL.COM'), 'email'],
    ['googlemail', em('p', 'googlemail.com'), 'email'],
    ['yahoo.com', em('p', 'yahoo.com'), 'email'],
    ['yahoo.com.ph', em('p', 'yahoo.com.ph'), 'email'],
    ['yahoo.co.uk', em('p', 'yahoo.co.uk'), 'email'],
    ['yahoo.fr', em('p', 'yahoo.fr'), 'email'],
    ['ymail', em('p', 'ymail.com'), 'email'],
    ['hotmail.com', em('p', 'hotmail.com'), 'email'],
    ['hotmail.co.uk', em('p', 'hotmail.co.uk'), 'email'],
    ['outlook', em('p', 'outlook.com'), 'email'],
    ['live', em('p', 'live.com'), 'email'],
    ['icloud', em('p', 'icloud.com'), 'email'],
    ['me.com', em('p', 'me.com'), 'email'],
    ['aol', em('p', 'aol.com'), 'email'],
    ['proton.me', em('p', 'proton.me'), 'email'],
    ['protonmail', em('p', 'protonmail.com'), 'email'],
    ['pm.me', em('p', 'pm.me'), 'email'],
    ["mcdonald's ph.mcd.com", em('p', 'ph.mcd.com'), 'email'],
    ["mcdonald's mcd.com.ph", em('p', 'mcd.com.ph'), 'email'],
    ["mcdonald's subdomain", em('p', 'store.ph.mcd.com'), 'email'],
    ['address in a sentence', `write to ${em('p.q', 'gmail.com')}, thanks`, 'email'],
    ['address in a mailto', `mailto:${em('p', 'gmail.com')}?subject=x`, 'email'],
  ]
  it.each(SEEN)('%s', (_label, line, kind) => {
    expect(kinds(line)).toEqual([kind])
  })

  it('reports the whole address, not a fragment', () => {
    const [s] = findShapes(`x ${em('fixture.person', 'yahoo.com.ph')} y`)
    expect(s.text).toBe(em('fixture.person', 'yahoo.com.ph'))
  })

  it('two shapes on one line are both found', () => {
    expect(kinds(`${sp('0917_000_0142')} and ${hy('34_0001422_5')}`)).toEqual(['phone', 'sss'])
  })
})

describe('shapes — decoys (not a hit)', () => {
  const DECOYS: [string, string][] = [
    ['uuid with a digit-only 4-4-4 run', hy('3f2b8c1e_0917_4000_8142_9ab0c1d2e3f4')],
    ['all-digit uuid', hy('12345678_0917_4000_8142_123456789012')],
    ['uuid, zero fill', hy('00000000_0000_4000_8000_000000000001')],
    ['iso date-time', '2026-10-12T09:17:00Z'],
    ['iso date', '2026-09-17'],
    ['epoch milliseconds containing a phone-shaped run', '1709170000142'],
    ['phone with one digit too many', '091700001421'],
    ['phone glued to a longer run in front', '10917000014'],
    ['decimal', '0.9170000142'],
    ['decimal with a 63 head', '63.91700001429'],
    ['version', 'v09.170.000'],
    ['hex literal', '0x09170000142a'],
    ['hex run', 'deadbeef09170000142'],
    ['joined to a longer hyphenated token', hy('5_0917_000_0142')],
    ['joined to a longer dotted token', dot('5_0917_000_0142')],
    ['card-shaped 4 groups', hy('1234_5678_9012_3456')],
    ['sss shape inside a longer hyphen run', hy('9_34_0001422_5_7')],
    ['tin shape with a 6-digit branch', hy('901_000_142_000001')],
    ['model number', 'ISO-9001-2015'],
    ['percentage / money', '₱09170.00 and 0.91%'],
    ['own domain', em('noreply', 'eaglewatch.ph')],
    ['example domain', em('user', 'example.com')],
    ['gmail as a suffix of another domain', em('p', 'notgmail.com')],
    ['gmail followed by more letters', em('p', 'gmail.community')],
    ['a bare @gmail.com mention', 'write to @gmail.com'],
    ['mcd lookalike', em('p', 'mcd.com.phx')],
    ['+ in front of a bare run (base64-ish)', 'abc+09170000142/def'],
    ['bracketed phone with a short tail', sp('(0917)_000_014')],
    ['bracketed phone with a wrong head', sp('(1917)_000_0142')],
    ['bracketed phone glued to a word', `a${sp('(0917)_000_0142')}`],
    ['bracketed phone glued to a longer run', `${sp('(0917)_000_01421')}`],
    ['bracketed non-mobile head', sp('(0817)_000_0142')],
    ['+63 bracketed non-mobile head', sp('+63_(817)_000_0142')],
  ]
  it.each(DECOYS)('%s', (_label, line) => {
    expect(findShapes(line)).toEqual([])
  })

  it('a decoy overlapping a real hit does not hide it (1234-5678-9012-3456 holds two 4-4-4 windows)', () => {
    expect(kinds(`${hy('1234_5678_9012_3456')} ${sp('0917_000_0142')}`)).toEqual(['phone'])
    expect(kinds(hy('5_0917_000_0142') + ' ' + hy('0917_000_0142'))).toEqual(['phone'])
  })
})

describe('synthetic values are excused — narrowly', () => {
  const SYNTHETIC_PHONES = [
    sp('0900_123_4567'),
    sp('+63_900_765_4321'),
    '09000000000',
    sp('0917_111_1111'),
    sp('0917_123_4567'),
    sp('0917_765_4321'),
    hy('0998_999_9999'),
    sp('(0900)_123_4567'),
    sp('(0_900)_123_4567'),
    sp('+63_(900)_765_4321'),
    sp('(+63)_900_765_4321'),
    dot('0900_123_4567'),
    sp('(0917)_111_1111'),
    sp('(0917)_123_4567'),
  ]
  it.each(SYNTHETIC_PHONES)('phone %s is synthetic', (p) => {
    expect(isSyntheticPhone(p)).toBe(true)
    expect(findShapes(p)[0].synthetic).toBe(true)
  })

  const REAL_LOOKING_PHONES = [
    sp('0901_234_5678'), // 901 is not the 900 convention
    sp('0917_123_4568'), // one digit off 1234567
    sp('0917_111_1112'),
    sp('0917_000_0142'),
    sp('+63_917_654_3210'),
    sp('(0917)_000_0142'),
    sp('(0901)_234_5678'),
    sp('(0_917)_123_4568'),
    sp('+63_(917)_654_3210'),
    sp('(+63)_917_000_0142'),
  ]
  it.each(REAL_LOOKING_PHONES)('phone %s is NOT synthetic', (p) => {
    expect(isSyntheticPhone(p)).toBe(false)
    expect(findShapes(p)[0].synthetic).toBe(false)
  })

  const SYNTHETIC_IDS: [string, string][] = [
    ['sss', hy('22_2222222_2')],
    ['sss', hy('12_3456789_0')],
    ['sss', hy('98_7654321_0')],
    ['philhealth', hy('98_765432109_8')],
    ['philhealth', hy('00_000000000_0')],
    ['tin', hy('123_456_789')],
    ['tin', hy('123_456_789_000')],
    ['tin', hy('123_456_789_731')], // judged on its first nine digits
    ['tin', hy('000_000_000')],
    ['pagibig', hy('1234_5678_9012')],
    ['pagibig', hy('9999_9999_9999')],
  ]
  it.each(SYNTHETIC_IDS)('%s %s is synthetic', (kind, id) => {
    expect(isSyntheticId(kind, id)).toBe(true)
    expect(findShapes(id)[0].synthetic).toBe(true)
  })

  const REAL_LOOKING_IDS: [string, string][] = [
    ['sss', hy('34_0001422_5')],
    ['sss', hy('12_3456789_1')], // run broken at the last digit
    ['philhealth', hy('12_000142233_7')],
    ['tin', hy('901_000_142')],
    ['tin', hy('901_000_142_00000')],
    ['pagibig', hy('1000_0142_2233')],
    ['pagibig', hy('1234_5678_9013')],
  ]
  it.each(REAL_LOOKING_IDS)('%s %s is NOT synthetic', (kind, id) => {
    expect(isSyntheticId(kind, id)).toBe(false)
    expect(findShapes(id)[0].synthetic).toBe(false)
  })

  // The ONE synthetic e-mail form: the local part ENDS in the tag +synthetic (case-insensitive) — the
  // analogue of the 0900 phone range. Domain-independent: a free-mail or McDonald's domain alike.
  const SYNTHETIC_EMAILS: [string, string][] = [
    ["mcdonald's ph.mcd.com", em('vokan.zirel+synthetic', 'ph.mcd.com')],
    ["mcdonald's mcd.com.ph", em('vokan.zirel+synthetic', 'mcd.com.ph')],
    ["mcdonald's subdomain", em('vokan.zirel+synthetic', 'store.ph.mcd.com')],
    ['gmail', em('vokan.zirel+synthetic', 'gmail.com')],
    ['yahoo.com.ph', em('p+synthetic', 'yahoo.com.ph')],
    ['upper case tag and domain', em('Vokan.Zirel+SYNTHETIC', 'PH.MCD.COM')],
    ['mixed case tag', em('p+Synthetic', 'gmail.com')],
    ['digits and dots before the tag', em('v.1234+synthetic', 'mcd.com.ph')],
    ['a second plus before the tag', em('a+b+synthetic', 'gmail.com')],
  ]
  it.each(SYNTHETIC_EMAILS)('e-mail %s is synthetic', (_label, addr) => {
    expect(isSyntheticEmailLocal(addr.slice(0, addr.indexOf('@')))).toBe(true)
    const shapes = findShapes(addr)
    expect(shapes.map((x) => x.kind)).toEqual(['email'])
    expect(shapes[0].text).toBe(addr) // still the whole address, just excused
    expect(shapes[0].synthetic).toBe(true)
  })

  // Only a local part that ENDS in +synthetic counts: a tag anywhere else, a longer word, a missing
  // plus or a tag on the domain side stays a finding. Untagged addresses are never synthetic, however
  // test-like their local part looks.
  const NOT_SYNTHETIC_EMAILS: [string, string][] = [
    ['+synthetics', em('p+synthetics', 'gmail.com')],
    ['+syntheticx', em('p+syntheticx', 'ph.mcd.com')],
    ['+synthetic.x', em('p+synthetic.x', 'gmail.com')],
    ['+synthetic-x', em('p+synthetic-x', 'mcd.com.ph')],
    ['+synthetic_x', em('p+synthetic_x', 'gmail.com')],
    ['+synthetic+b (tag in the middle)', em('a+synthetic+b', 'gmail.com')],
    ['synthetic+x (tag is the prefix)', em('synthetic+x', 'gmail.com')],
    ['+synth (truncated tag)', em('x+synth', 'gmail.com')],
    ['+synthetc (misspelt tag)', em('x+synthetc', 'ph.mcd.com')],
    ['no plus: .synthetic', em('p.synthetic', 'gmail.com')],
    ['no plus: -synthetic', em('p-synthetic', 'ph.mcd.com')],
    ['no plus: synthetic only', em('synthetic', 'gmail.com')],
    ['tag on the domain side', em('p', 'synthetic.ph.mcd.com')],
    ['untagged: 0000', em('0000', 'gmail.com')],
    ['untagged: test', em('test', 'gmail.com')],
    ['untagged: fixture.person', em('fixture.person', 'ph.mcd.com')],
  ]
  it.each(NOT_SYNTHETIC_EMAILS)('e-mail with %s is NOT synthetic', (_label, addr) => {
    expect(isSyntheticEmailLocal(addr.slice(0, addr.indexOf('@')))).toBe(false)
    const shapes = findShapes(addr)
    expect(shapes.map((x) => x.kind)).toEqual(['email'])
    expect(shapes[0].synthetic).toBe(false)
  })

  it('a tag must be glued to its own address: a separate word in front or a neighbour does not lend it', () => {
    // a space ends the local part, so the tag word in front belongs to nothing
    expect(findShapes(`+synthetic ${em('p', 'gmail.com')}`).map((x) => x.synthetic)).toEqual([false])
    // each address is judged alone, on both sides of a comma
    expect(findShapes(`${em('a+synthetic', 'gmail.com')},${em('b', 'gmail.com')}`).map((x) => x.synthetic)).toEqual([true, false])
    expect(findShapes(`${em('a', 'gmail.com')},${em('b+synthetic', 'gmail.com')}`).map((x) => x.synthetic)).toEqual([false, true])
  })

  it('a tagged address is counted, not reported; an untagged one at the same domain is still a finding', () => {
    const r = hits('x.ts', [
      `const a = '${em('vokan.zirel+synthetic', 'ph.mcd.com')}'`,
      `const b = '${em('vokan.zirel+synthetic', 'mcd.com.ph')}'`,
      `const c = '${em('vokan.zirel+synthetic', 'gmail.com')}'`,
      `const d = '${em('vokan.zirel', 'ph.mcd.com')}'`,
    ].join('\n'))
    expect(r.synthetic).toBe(3)
    expect(r.findings).toEqual([{ line: 4, col: 12, kind: 'email', shape: em('x'.repeat(11), 'ph.mcd.com') }])
  })

  it('a synthetic value is counted, not reported', () => {
    const r = hits('x.ts', `const a = '${sp('0900_123_4567')}'\nconst b = '${hy('12_3456789_0')}'`)
    expect(r.findings).toEqual([])
    expect(r.synthetic).toBe(2)
  })
})

describe('reports a masked shape, never a value', () => {
  it.each([
    ['phone', sp('0917_000_0142'), '#### ### ####'],
    ['phone', '+639170000142', '+############'], // pii-ok: planted shape for the guard's own unit test
    ['phone', sp('(0917)_000_0142'), '(####) ### ####'],
    ['phone', sp('+63_(917)_000_0142'), '+## (###) ### ####'],
    ['sss', hy('34_0001422_5'), '##-#######-#'],
    ['email', em('fixture.person', 'gmail.com'), 'xxxxxxxxxxxx@gmail.com'], // pii-ok: planted shape for the guard's own unit test
    ['email', em('p', 'ph.mcd.com'), 'x@ph.mcd.com'], // pii-ok: planted shape for the guard's own unit test
  ])('%s', (kind, value, shape) => {
    expect(maskShape(kind, value)).toBe(shape)
  })

  it('the finding carries the shape and position only', () => {
    const r = hits('x.ts', `const a = '${sp('0917_000_0142')}'`)
    expect(r.findings).toEqual([{ line: 1, col: 12, kind: 'phone', shape: '#### ### ####' }])
    expect(JSON.stringify(r)).not.toContain('0142')
  })
})

// Rule P, name. Catches: a person's "Surname, Given M." pasted into a code comment beside their guard code
// (the way a real roster row reaches a public repo), while the string fixtures that pair invented names with
// guard codes stay quiet. All names below are INVENTED and not in the demo world.
describe('name next to a guard code — comments only', () => {
  const NAME = 'Vellamor, Quintin R.'
  const names = (path: string, text: string) => (hits(path, text).findings as { kind: string }[]).filter((f) => f.kind === 'name')

  it('an invented name beside a guard code in a comment is a finding with a masked shape', () => {
    const r = hits('x.ts', `// roster row ${NAME} guard 4821 was wrong\nconst a = 1`)
    expect(r.findings).toEqual([{ line: 1, col: 15, kind: 'name', shape: 'Xxxxxxxx, Xxxxxxx X.' }])
    expect(JSON.stringify(r)).not.toContain('Vellamor')
  })

  it.each([
    ['ts block comment', 'x.ts', `/*\n * ${NAME} 4821\n */`],
    ['sql line comment', 'x.sql', `-- ${NAME} (4821)`],
    ['py comment', 'x.py', `# ${NAME} 4821`],
    ['label form', 'x.ts', `// ${NAME}, guard code G17`],
    ['two given names and an initial', 'x.ts', '// Dela Cruz, Maria Teresa S. 4821'],
  ])('%s', (_label, path, text) => {
    expect(names(path, text)).toHaveLength(1)
  })

  it('the same name and code in a string, a template or a fixture object is not looked at', () => {
    const text = `const a = '${NAME} 4821'\nconst b = \`${NAME} 4821\`\nconst c = { full_name: '${NAME}', guard_code: '4821' }`
    expect(hits('x.ts', text).findings).toEqual([])
  })

  it('a demo-world name (scripts/guides/guide-world.mjs) and a placeholder are excused and counted', () => {
    expect(isSyntheticName('Magbanua', 'Leopoldo')).toBe(true)
    expect(isSyntheticName('Dimaculangan', 'Lorenzo')).toBe(true)
    const r = hits('x.ts', '// Magbanua, Leopoldo S. 90100\n// Doe, John 4821')
    expect(r.findings).toEqual([])
    expect(r.synthetic).toBe(2)
  })

  it('a compound surname is excused only as a whole pair: "De Magbanua, Leopoldo" is not the demo-world "Magbanua, Leopoldo"', () => {
    const r = hits('x.ts', '// De Magbanua, Leopoldo 4821')
    expect((r.findings as { kind: string }[]).filter((x) => x.kind === 'name')).toHaveLength(1)
    expect(r.synthetic).toBe(0)
  })

  it.each([
    ['no guard code on the line', `// ${NAME} was moved`],
    ['a year is not a guard code', `// ${NAME} 2026`],
    ['an issue number is not a guard code', `// ${NAME} (#4821)`],
    ['a sentence word in the surname slot', '// Otherwise, Guard 4821 is skipped'],
    ['a place with a trailing capitalised word', '// Caloocan, Metro Manila 4821'],
    ['upper-case words are not names', '// SECURITY DEFINER, SET 4821'],
  ])('is not a hit: %s', (_label, text) => {
    expect(names('x.ts', text)).toEqual([])
  })

  it('a valid marker excuses it, a reasonless one does not', () => {
    expect(names('x.ts', `// ${M} invented control value\n// ${NAME} 4821`)).toEqual([])
    expect(names('x.ts', `// ${M}\n// ${NAME} 4821`)).toHaveLength(1)
  })
})

describe('file types', () => {
  const KINDS: [string, string | null][] = [
    ['a.ts', 'c'], ['a.tsx', 'c'], ['a.mjs', 'c'], ['a.js', 'c'], ['a.cjs', 'c'], ['a.mts', 'c'],
    ['a.css', 'css'],
    ['a.sql', 'sql'],
    ['a.py', 'py'],
    ['a.sh', 'hash'], ['a.yml', 'hash'], ['a.yaml', 'hash'], ['a.toml', 'hash'], ['.gitignore', 'hash'], ['.github/CODEOWNERS', 'hash'],
    ['a.md', 'md'],
    ['a.html', 'html'], ['a.svg', 'html'], ['a.xml', 'html'],
    ['a.json', null], ['a.csv', null], ['a.tsv', null], ['a.snap', null], ['a.fixture', null], ['a.txt', null],
    ['.ts', null], // a dotfile named like an extension is not a ts file
  ]
  it.each(KINDS)('%s -> %s', (path, kind) => {
    expect(commentKind(path)).toBe(kind)
  })
  it('an extensionless script with a shebang can hold # comments', () => {
    expect(commentKind('scripts/verify', '#!/usr/bin/env sh')).toBe('hash')
    expect(commentKind('scripts/verify', 'echo hi')).toBeNull()
  })
  it.each([
    ['a.png', 'skip'], ['a.JPG', 'skip'], ['a.ttf', 'skip'], ['a.woff2', 'skip'], ['a.mp4', 'skip'],
    ['package-lock.json', 'skip'], ['sub/package-lock.json', 'skip'],
    ['a.pdf', 'data-only'], ['a.xlsx', 'data-only'], ['a.zip', 'data-only'], ['a.sqlite3', 'data-only'],
    ['a.csv', 'text'], ['a.tsv', 'text'], ['a.json', 'text'], ['a.ts', 'text'], ['a.svg', 'text'],
  ])('%s is %s', (path, cls) => {
    expect(fileClass(path)).toBe(cls)
  })
})

describe('Rule D — data files', () => {
  const EXT = ['xls', 'xlsx', 'xlsm', 'xlsb', 'ods', 'csv', 'tsv', 'numbers', 'parquet', 'sqlite', 'sqlite3', 'db', 'mdb', 'accdb', 'pdf', 'doc', 'docx', 'zip', '7z', 'rar', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'icns', 'bmp', 'tif', 'tiff', 'heic', 'heif', 'ttf', 'otf', 'woff', 'woff2', 'eot', 'mp3', 'mp4', 'm4a', 'mov', 'webm', 'wav', 'ogg', 'avi', 'mkv']
  it.each(EXT)('.%s is red', (ext) => {
    expect(dataFileFindings([`data/x.${ext}`], []).map((f: any) => f.ext)).toEqual([ext])
  })
  it('the extension is judged case-insensitively and on the last segment only', () => {
    expect(dataFileFindings(['a/B.XLSX', 'a/c.Csv'], []).length).toBe(2)
    expect(dataFileFindings(['a/x.xlsx.bak', 'a/xlsx', 'a/notes.md', 'a/x.tar.gz', 'a/x.json', 'a/x.ts'], [])).toEqual([])
  })
  const sha = (s: string) => createHash('sha256').update(s).digest('hex')
  it('an allowlisted file is not reported; an unlisted sibling still is', () => {
    const allow = [{ path: 'a/ok.pdf', sha256: sha('ok'), reason: 'synthetic sample for the guide' }]
    expect(dataFileFindings(['a/ok.pdf', 'a/bad.pdf'], allow, () => sha('ok')).map((f: any) => f.file)).toEqual(['a/bad.pdf'])
  })
  it('accepts a png listed with matching sha256', () => {
    // Failure caught: the hash check rejecting an approved asset would turn lint:pii red on every unchanged icon.
    const allow = [{ path: 'public/icons/icon-192.png', sha256: sha('icon v1'), reason: 'PWA icon; visual check at export Gate D' }]
    expect(dataFileFindings(['public/icons/icon-192.png'], allow, () => sha('icon v1'))).toEqual([])
  })
  it('rejects an allowlisted png whose content changed (hash mismatch)', () => {
    // Failure caught: a screenshot swapped for one showing real data keeps its old approval and reaches the public tree.
    const allow = [{ path: 'public/guides/x/shot.png', sha256: sha('shot v1'), reason: 'guide screenshot; visual check at export Gate D' }]
    const f = dataFileFindings(['public/guides/x/shot.png'], allow, () => sha('shot v2 with a real name on it'))
    expect(f.map((x: any) => [x.file, x.why])).toEqual([['public/guides/x/shot.png', 'hash-mismatch']])
  })
  it('rejects an unlisted xlsx', () => {
    // Failure caught: a real roster or payroll workbook committed outside the allowlist.
    const f = dataFileFindings(['lib/import/fixtures/roster.xlsx'], [], () => sha('anything'))
    expect(f.map((x: any) => [x.file, x.why])).toEqual([['lib/import/fixtures/roster.xlsx', 'unlisted']])
  })
  it('an unreadable file (no hash) never matches its entry', () => {
    const allow = [{ path: 'a/x.png', sha256: sha('x'), reason: 'PWA icon; visual check at export Gate D' }]
    expect(dataFileFindings(['a/x.png'], allow, () => null).map((f: any) => f.why)).toEqual(['hash-mismatch'])
  })
  it('the real allowlist: every entry has a 64-hex sha256 and its file still hashes to it', () => {
    for (const e of DATA_FILE_ALLOWLIST) {
      expect(e.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(dataFileFindings([e.path], DATA_FILE_ALLOWLIST)).toEqual([])
    }
  })
  it('the real allowlist: every entry names a data file and carries a reason', () => {
    for (const e of DATA_FILE_ALLOWLIST) {
      expect(isDataFile(e.path)).toBe(true) // Rule D judges the extension (images and fonts included)
      expect(e.reason.trim().length).toBeGreaterThanOrEqual(12)
    }
  })
})

describe('Rule L — docs/ is an allowlist', () => {
  it('rejects an unlisted docs/ file (narrative docs stay out of the public tree)', () => {
    // Failure caught: a plan, spec, ship report or audit committed under docs/ ships in the public export.
    const tracked = [
      'docs/superpowers/plans/2026-12-01-some-plan.md',
      'docs/ship-reports/2026-12-01-report.html',
      'docs/audits/2026-12-01-incident.sql',
      'docs/runbooks/2026-12-01-launch.md',
      'docs/agent-guide/overview.md',
      'docs/runbooks/2026-12-01-thing-rollback.sql',
      'docs/rls/batches/b3.prod.json',
      'docs/rls/README.md',
      'docs/guides/2026-12-01-guide.pdf',
      'lib/notes/docs/plans.md', // not under docs/
    ]
    expect(docsFindings(tracked).map((f: any) => f.file)).toEqual([
      'docs/superpowers/plans/2026-12-01-some-plan.md',
      'docs/ship-reports/2026-12-01-report.html',
      'docs/audits/2026-12-01-incident.sql',
      'docs/runbooks/2026-12-01-launch.md',
    ])
  })
  it('a glob entry covers one folder level only: a narrative file one level down is still red', () => {
    expect(docsFindings(['docs/runbooks/old/notes.sql', 'docs/rls/batches/old/b1.json', 'docs/agent-guide/x/y.md']).length).toBe(3)
  })
  it('the real allowlist is sound (consumer named, no duplicate, no stale exact path)', () => {
    const exact = DOCS_ALLOWLIST.filter((e: any) => !e.pattern.includes('*')).map((e: any) => e.pattern)
    expect(docsAllowlistProblems({ allowlist: DOCS_ALLOWLIST, tracked: new Set(exact) })).toEqual([])
    expect(docsAllowlistProblems({ allowlist: [{ pattern: 'docs/gone.json', consumer: 'scripts/x.mjs:1 reads it' }], tracked: new Set() }).join('\n')).toMatch(/stale/)
  })
})

describe('markers — honoured in a REAL comment', () => {
  const HIT = sp('0917_000_0142')
  type Case = [label: string, path: string, text: string, marked: number, found: number]
  const HONOURED: Case[] = [
    ['ts, same line', 'a.ts', `const a = '${HIT}' // ${M} invented value`, 1, 0],
    ['ts, line above', 'a.ts', `// ${M} invented value\nconst a = '${HIT}'`, 1, 0],
    ['ts, block comment, same line', 'a.ts', `const a = '${HIT}' /* ${M} invented value */`, 1, 0],
    ['ts, block comment, line above', 'a.ts', `/* ${M} invented value */\nconst a = '${HIT}'`, 1, 0],
    ['ts, jsx comment above', 'a.tsx', `{/* ${M} invented value */}\n<p>${HIT}</p>`, 1, 0],
    ['ts, quote before a real comment', 'a.ts', `const a = "don't" + '${HIT}' // ${M} invented value`, 1, 0],
    ['ts, comment inside a template expression', 'a.ts', `const a = \`\${/* ${M} invented value */ 1} ${HIT}\``, 1, 0],
    ['ts, after a regex literal', 'a.ts', `const r = /["']/g.test('${HIT}') // ${M} invented value`, 1, 0],
    ['css, block comment above', 'a.css', `/* ${M} invented value */\n.a::after { content: "${HIT}" }`, 1, 0],
    ['sql, -- same line', 'a.sql', `insert into t values ('${HIT}'); -- ${M} invented value`, 1, 0],
    ['sql, -- above', 'a.sql', `-- ${M} invented value\ninsert into t values ('${HIT}');`, 1, 0],
    ['sql, block above', 'a.sql', `/* ${M} invented value */\ninsert into t values ('${HIT}');`, 1, 0],
    ['sql, nested block comment', 'a.sql', `/* a /* b */ ${M} still inside the outer comment */\ninsert into t values ('${HIT}');`, 1, 0],
    ['sql, comment inside a dollar-quoted body', 'a.sql', `do $$ begin\n-- ${M} invented value\ninsert into t values ('${HIT}');\nend $$;`, 1, 0],
    ['py, # same line', 'a.py', `a = "${HIT}"  # ${M} invented value`, 1, 0],
    ['py, # above', 'a.py', `# ${M} invented value\na = "${HIT}"`, 1, 0],
    ['sh, # above', 'a.sh', `# ${M} invented value\necho "${HIT}"`, 1, 0],
    ['yaml, # after whitespace', 'a.yml', `phone: "${HIT}" # ${M} invented value`, 1, 0],
    ['toml, # above', 'a.toml', `# ${M} invented value\nphone = "${HIT}"`, 1, 0],
    ['extensionless script with a shebang', 'bin/tool', `#!/bin/sh\n# ${M} invented value\necho "${HIT}"`, 1, 0],
    ['md, html comment above', 'a.md', `<!-- ${M} invented value -->\nCall ${HIT}`, 1, 0],
    ['md, html comment same line', 'a.md', `Call ${HIT} <!-- ${M} invented value -->`, 1, 0],
    ['html, comment above', 'a.html', `<!-- ${M} invented value -->\n<p>${HIT}</p>`, 1, 0],
    ['svg, comment above', 'a.svg', `<!-- ${M} invented value -->\n<text>${HIT}</text>`, 1, 0],
  ]
  it.each(HONOURED)('%s', (_label, path, text, marked, found) => {
    const r = hits(path, text)
    expect(r.marked).toBe(marked)
    expect(r.findings.length).toBe(found)
    expect(r.markers.withReason).toBe(1)
  })
})

describe('markers — NOT honoured', () => {
  const HIT = sp('0917_000_0142')
  type Case = [label: string, path: string, text: string]
  const NOT_HONOURED: Case[] = [
    // not a comment: the language has a literal here (the #1084 family)
    ['ts, inside a string', 'a.ts', `const a = '${M} invented value ${HIT}'`],
    ['ts, inside a double-quoted string', 'a.ts', `const a = "${M} invented value ${HIT}"`],
    ['ts, inside a template literal (marker on the line above the hit)', 'a.ts', `const a = \`\n// ${M} invented value\n${HIT}\``],
    ['ts, inside a nested template literal', 'a.ts', `const a = \`\${\`// ${M} invented value\`} ${HIT}\``],
    ['ts, inside a regex literal', 'a.ts', `const r = /\\/\\/ ${M} invented value/.test('${HIT}')`],
    ['ts, a // inside a string does not start a comment', 'a.ts', `const u = 'https://x.test/${M} invented value'; const a = '${HIT}'`],
    ['css, // is not a css comment', 'a.css', `.a { background: url(//x.test/${M}) } /* x */\n.b::after { content: "${HIT}" }`],
    ['sql, inside a string', 'a.sql', `select '-- ${M} invented value', '${HIT}';`],
    ['sql, inside an E-string with an escaped quote', 'a.sql', `select E'it\\'s -- ${M} invented value', '${HIT}';`],
    ['sql, inside a quoted identifier', 'a.sql', `select "-- ${M} invented value", '${HIT}';`],
    ['sql, a doubled quote does not end the string early', 'a.sql', `select 'it''s -- ${M} invented value', '${HIT}';`],
    ['py, inside a string', 'a.py', `a = "# ${M} invented value ${HIT}"`],
    ['py, inside a docstring', 'a.py', `a = """\n# ${M} invented value\n${HIT}\n"""`],
    ['py, inside a single-quoted docstring', 'a.py', `a = '''\n# ${M} invented value\n${HIT}\n'''`],
    ['sh, # glued to a word is not a comment', 'a.sh', `echo a#${M} invented value ${HIT}`],
    ['sh, inside a string', 'a.sh', `echo "# ${M} invented value" "${HIT}"`],
    ['md, inside a code span', 'a.md', `\`<!-- ${M} invented value -->\` ${HIT}`],
    ['md, inside a fenced block', 'a.md', `\`\`\`\n<!-- ${M} invented value -->\n${HIT}\n\`\`\``],
    ['md, inside a tilde fence', 'a.md', `~~~\n<!-- ${M} invented value -->\n${HIT}\n~~~`],
    // a different token
    ['ts, a longer token', 'a.ts', `const a = '${HIT}' // x-${M} invented value`],
    ['ts, a different word', 'a.ts', `const a = '${HIT}' // pii-read: invented value`],
    // files that cannot hold a comment
    ['json, whatever it says', 'a.json', `{\n"x": "${M} invented value",\n"p": "${HIT}"\n}`],
    ['csv', 'a.csv', `${M} invented value\n${HIT}`],
    ['tsv', 'a.tsv', `${M} invented value\t${HIT}`],
    ['unknown extension', 'a.snap', `// ${M} invented value\n${HIT}`],
    // placement
    ['ts, two lines above', 'a.ts', `// ${M} invented value\n\nconst a = '${HIT}'`],
    ['ts, the line BELOW the hit', 'a.ts', `const a = '${HIT}'\n// ${M} invented value`],
    ['md, comment two lines above', 'a.md', `<!-- ${M} invented value -->\n\nCall ${HIT}`],
  ]
  it.each(NOT_HONOURED)('%s', (_label, path, text) => {
    const r = hits(path, text)
    expect(r.marked).toBe(0)
    expect(r.findings.length).toBe(1)
  })

  it('a quoted marker is counted as raw but not as a marker in a comment (the cross-check)', () => {
    const { raw, markers } = findMarkers(`const a = '${M} x'\n// ${M} real reason\n/* ${M} other */ const b = \`${M} y\``, 'c')
    expect(raw).toBe(4)
    expect(markers.map((m) => m.line)).toEqual([2, 3])
  })
})

describe('markers — the reason is mandatory', () => {
  const HIT = sp('0917_000_0142')
  const REJECTED: [string, string, string][] = [
    ['ts, bare', 'a.ts', `const a = '${HIT}' // ${M}`],
    ['ts, only spaces after the colon', 'a.ts', `const a = '${HIT}' // ${M}    `],
    ['ts, block comment terminator is not a reason', 'a.ts', `const a = '${HIT}' /* ${M} */`],
    ['ts, block comment terminator, no space', 'a.ts', `const a = '${HIT}' /* ${M}*/`],
    ['ts, jsdoc star is not a reason', 'a.ts', `/**\n * ${M}\n */\nconst a = '${HIT}'`],
    ['ts, punctuation only', 'a.ts', `const a = '${HIT}' // ${M} --`],
    ['sql, bare', 'a.sql', `insert into t values ('${HIT}'); -- ${M}`],
    ['sql, block terminator', 'a.sql', `insert into t values ('${HIT}'); /* ${M} */`],
    ['py, bare', 'a.py', `a = "${HIT}"  # ${M}`],
    ['md, html terminator is not a reason', 'a.md', `Call ${HIT} <!-- ${M} -->`],
    ['html, terminator without a space', 'a.html', `<p>${HIT}</p> <!-- ${M}-->`],
  ]
  it.each(REJECTED)('%s', (_label, path, text) => {
    const r = hits(path, text)
    expect(r.marked).toBe(0)
    expect(r.findings.length).toBe(1)
    expect(r.markers.withoutReason).toBe(1)
  })

  // The #1081 trap: a separator search that crosses the newline takes the NEXT line's comment as the reason.
  it.each([
    ['ts', 'a.ts', `const a = '${HIT}' // ${M}\n// words on the next comment line`],
    ['ts, hit on the next line', 'a.ts', `// ${M}\n// some other comment\nconst a = '${HIT}'`],
    ['ts, hit on the same line, next line is a comment', 'a.ts', `const a = '${HIT}' // ${M}\n// reason: invented`],
    ['sql', 'a.sql', `insert into t values ('${HIT}'); -- ${M}\n-- the next comment`],
    ['py', 'a.py', `a = "${HIT}"  # ${M}\n# the next comment`],
    ['sh', 'a.sh', `echo "${HIT}" # ${M}\n# the next comment`],
    ['md', 'a.md', `Call ${HIT} <!-- ${M}\nreason on the next line -->`],
    ['ts block comment', 'a.ts', `const a = '${HIT}' /* ${M}\n   reason on the next line */`],
  ])('reason on the NEXT line is rejected — %s', (_label, path, text) => {
    const r = hits(path, text)
    expect(r.marked).toBe(0)
    expect(r.findings.length).toBe(1)
    expect(r.markers.withReason).toBe(0)
  })

  it('a one-letter-or-digit reason is still a reason; the reason may contain anything after that', () => {
    expect(hits('a.ts', `const a = '${HIT}' // ${M} x`).marked).toBe(1)
    expect(hits('a.ts', `const a = '${HIT}' // ${M}\t7 -- anything: (really)`).marked).toBe(1)
  })
})

describe('comment spans — the tokenizer', () => {
  const text = (kind: string, src: string) => commentSpans(src, kind).map((s) => src.slice(s.start, s.end))
  it('c: line, block, none inside strings / templates / regexes', () => {
    expect(text('c', "a // one\nb /* two */ c")).toEqual([' one', ' two '])
    expect(text('c', "const s = '// no'; const t = \"/* no */\"; const u = `// no ${1} /* no */`")).toEqual([])
    expect(text('c', 'const r = /\\/\\/ no/g; // yes')).toEqual([' yes'])
    expect(text('c', 'const r = /[/]/; // yes')).toEqual([' yes'])
    expect(text('c', 'const a = `x ${ `y ${ 1 } /* no */` } // no\n`; // yes')).toEqual([' yes'])
  })
  it('c: a jsx text apostrophe does not swallow the comment after it', () => {
    expect(text('c', "<p>Don't</p> {/* yes */}")).toEqual([' yes '])
  })
  it('c: a closing jsx tag is not a regex', () => {
    expect(text('c', '<a>x</a> // yes')).toEqual([' yes'])
  })
  it('sql: nested blocks, -- , strings, dollar quotes', () => {
    expect(text('sql', "select 1 -- one\n/* a /* b */ c */ select 'x -- no'")).toEqual([' one', ' a /* b */ c '])
    expect(text('sql', "select $$ a $$, 'b' /* yes */")).toEqual([' yes '])
    expect(text('sql', 'do $f$ begin -- yes\nend $f$')).toEqual([' yes'])
  })
  it('py and hash', () => {
    expect(text('py', 'a = "# no"  # yes\nb = """\n# no\n"""')).toEqual([' yes'])
    expect(text('hash', 'a="# no" # yes\nb=c#no\n# also yes')).toEqual([' yes', ' also yes'])
  })
  it('md and html', () => {
    expect(text('md', '<!-- yes --> `<!-- no -->`\n```\n<!-- no -->\n```\n<!-- also\nyes -->')).toEqual([' yes ', ' also\nyes '])
    expect(text('html', '<!-- a --><p>x</p><!-- b -->')).toEqual([' a ', ' b '])
  })
  it('an unterminated comment runs to the end of the file; an unterminated string never invents a comment', () => {
    expect(text('c', 'a /* open')).toEqual([' open'])
    expect(text('sql', "select 'open -- no")).toEqual([])
  })
  it('kinds with no comment syntax have no spans', () => {
    expect(commentSpans('// x', null as any)).toEqual([])
  })
})

describe('file-level allowlist', () => {
  const HIT = sp('0917_000_0142')
  const MAIL = em('fixture.person', 'gmail.com')
  const allow = [{ path: 'data/a.json', rules: ['phone'], reason: 'invented fixture values for the test' }]

  it('excuses only the listed rules in only the listed file', () => {
    const text = `{"p": "${HIT}", "e": "${MAIL}"}`
    const listed = hits('data/a.json', text, allow)
    expect(listed.findings.map((f: any) => f.kind)).toEqual(['email'])
    expect(listed.allowlisted).toEqual({ phone: 1 })
    expect(hits('data/b.json', text, allow).findings.map((f: any) => f.kind)).toEqual(['phone', 'email'])
  })

  const base = { dataAllowlist: [] as any[], tracked: new Set(['data/a.json', 'data/a.ts', 'x.pdf']), used: new Map([['data/a.json', new Set(['phone'])]]) }
  it('a sound entry has no problems', () => {
    expect(allowlistProblems({ ...base, fileAllowlist: allow })).toEqual([])
  })
  it.each([
    ['a missing reason', [{ ...allow[0], reason: '' }], /reason/],
    ['a reason that is not a reason', [{ ...allow[0], reason: 'ok' }], /reason/],
    ['a stale path', [{ ...allow[0], path: 'data/gone.json' }], /stale/],
    ['an unknown rule', [{ ...allow[0], rules: ['phones'] }], /unknown rule/],
    ['no rules', [{ ...allow[0], rules: [] }], /non-empty/],
    ['a rule that suppresses nothing', [{ ...allow[0], rules: ['phone', 'email'] }], /"email" suppresses nothing/],
    ['a file that can hold a comment', [{ ...allow[0], path: 'data/a.ts' }], /can hold a comment/],
    ['a duplicate', [allow[0], allow[0]], /twice/],
  ])('%s is a problem', (_label, fileAllowlist, re) => {
    expect(allowlistProblems({ ...base, fileAllowlist: fileAllowlist as any }).join('\n')).toMatch(re)
  })

  it('data-file entries: stale, not a data file, reasonless and duplicate ones are problems', () => {
    const problems = allowlistProblems({
      ...base,
      fileAllowlist: [],
      dataAllowlist: [
        { path: 'x.pdf', sha256: 'ab'.repeat(32), reason: 'synthetic sample for the guide' },
        { path: 'gone.pdf', sha256: 'ab'.repeat(32), reason: 'synthetic sample for the guide' },
        { path: 'data/a.json', sha256: 'ab'.repeat(32), reason: 'synthetic sample for the guide' },
        { path: 'x.pdf', sha256: 'ab'.repeat(32), reason: '' },
      ],
    })
    expect(problems.join('\n')).toMatch(/gone\.pdf: stale/)
    expect(problems.join('\n')).toMatch(/data\/a\.json: not a data file/)
    expect(problems.join('\n')).toMatch(/x\.pdf: listed twice/)
    expect(problems.join('\n')).toMatch(/x\.pdf: the reason/)
    expect(problems.length).toBe(4)
  })

  it('a data-file entry without a real sha256 is a problem', () => {
    const problems = allowlistProblems({ ...base, fileAllowlist: [], dataAllowlist: [{ path: 'x.pdf', reason: 'synthetic sample for the guide' }, { path: 'x.pdf'.replace('x', 'y'), sha256: 'ABC', reason: 'synthetic sample for the guide' }] })
    expect(problems.filter((p) => /sha256 must be/.test(p)).length).toBe(2)
  })
})

describe('planted fixtures (anti-blindness)', () => {
  const read = () => Object.fromEntries(readdirSync(FIXTURE_DIR).map((n) => [n, readFileSync(join(FIXTURE_DIR, n), 'utf8')]))

  it('match FIXTURE_EXPECTED exactly: 43 planted findings', () => {
    const r = evaluateFixtures(read())
    expect(r.problems).toEqual([])
    expect(r.total).toBe(43)
    expect(r.expectedTotal).toBe(43)
  })

  it('cover every comment syntax and every rule', () => {
    const files = Object.keys(FIXTURE_EXPECTED)
    for (const ext of ['ts', 'sql', 'py', 'md', 'html', 'sh', 'json']) expect(files.some((f) => f.endsWith(`.${ext}`))).toBe(true)
    const kindsSeen = new Set(Object.values(FIXTURE_EXPECTED).flatMap((e) => Object.keys(e.findings)))
    expect([...kindsSeen].sort()).toEqual(['email', 'philhealth', 'pagibig', 'phone', 'sss', 'tin'].sort())
    expect(FIXTURE_FILE_ALLOWLIST.length).toBeGreaterThan(0)
  })

  const MUTATIONS: [string, string, (s: string) => string][] = [
    ['a synthetic value stops being synthetic', 'planted.ts', (s) => s.replace(sp('0900_123_4567'), sp('0917_123_4569'))],
    ['a synthetic e-mail tag is broken', 'planted.ts', (s) => s.replace('+synthetic@', '+synthetics@')],
    ['a marker loses its reason', 'planted.ts', (s) => s.replace('// pii-ok: invented control value, line above', '// pii-ok:')],
    ['a marker is deleted', 'planted.ts', (s) => s.replace(" // pii-ok: invented control value, same line", '')],
    ['a decoy turns into a hit', 'planted.ts', (s) => s.replace(hy('1234_5678_9012_3456'), hy('1234_5678_9012'))],
    ['a bracketed phone stops being a hit', 'planted.ts', (s) => s.replace(sp("bracketed: '(0917)_000_0142'"), sp("bracketed: '(0917)_000_014'"))],
    ['a bracketed +63 phone stops being a hit', 'planted.ts', (s) => s.replace(sp("'+63_(917)_000_0142'"), sp("'+63_(817)_000_0142'"))],
    ['a bracketed synthetic phone stops being synthetic', 'planted.ts', (s) => s.replace(sp("'(0900)_123_4567'"), sp("'(0917)_123_4569'"))],
    ['the glued-to-a-word bracket decoy turns into a hit', 'planted.ts', (s) => s.replace(sp("'a(0917)_000_0142'"), sp("' (0917)_000_0142'"))],
    ['a hit disappears', 'planted.sql', (s) => s.replace("insert into t values ('0998 000 0142');", '')], // pii-ok: planted shape for the guard's own unit test
    ['the dollar-quote comment loses its comment syntax', 'planted.sql', (s) => s.replace('-- pii-ok: a comment inside', 'pii-ok: a comment inside')],
    ['the docstring marker becomes a real comment', 'planted.py', (s) => s.replace('docstring = """', 'docstring = ""')],
    ['the md code-span marker becomes a real comment', 'planted.md', (s) => s.replace('`<!-- pii-ok: not a comment -->`', '<!-- pii-ok: not a comment -->')],
  ]
  it.each(MUTATIONS)('goes red when %s', (_label, file, mutate) => {
    const files = read()
    const before = files[file]
    files[file] = mutate(before)
    expect(files[file]).not.toBe(before) // the mutation really applied
    expect(evaluateFixtures(files).ok).toBe(false)
  })

  it('goes red when a file is missing or an unexpected one appears', () => {
    const files = read()
    delete files['planted.py']
    expect(evaluateFixtures(files).problems.join('\n')).toMatch(/missing fixture file planted\.py/)
    expect(evaluateFixtures({ ...read(), 'extra.ts': '' }).problems.join('\n')).toMatch(/unexpected fixture file extra\.ts/)
  })
})

describe('CLI', () => {
  const run = (args: string[]) => spawnSync(process.execPath, ['scripts/check-committed-pii.mjs', ...args], { encoding: 'utf8' })

  it('--self-test-only passes on the committed fixtures', () => {
    const r = run(['--self-test-only'])
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('43/43 planted findings')
  })

  it('exits 2 when the fixture folder is empty (a blind matcher or a lost folder)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pii-empty-'))
    try {
      const r = run(['--self-test-only', `--fixture-dir=${dir}`])
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('self-test failed')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('exits 2 when one planted fixture drifts from its expectation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pii-drift-'))
    try {
      cpSync(FIXTURE_DIR, dir, { recursive: true })
      const f = join(dir, 'planted.ts')
      writeFileSync(f, readFileSync(f, 'utf8').replace(sp('0900_123_4567'), sp('0917_123_4569')))
      const r = run(['--self-test-only', `--fixture-dir=${dir}`])
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('planted.ts')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('explicit files: a hit exits 1 and prints a masked shape, never the value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pii-file-'))
    try {
      const f = join(dir, 'x.ts')
      writeFileSync(f, `export const a = '${sp('0917_000_0142')}'\nexport const b = '${em('fixture.person', 'gmail.com')}'\n`)
      const r = run([f])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('[P phone]')
      expect(r.stderr).toContain('#### ### ####')
      expect(r.stderr).not.toContain('0142')
      expect(r.stderr).not.toContain('fixture.person')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('explicit files: a synthetic value and a marked one exit 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pii-ok-'))
    try {
      const f = join(dir, 'x.ts')
      writeFileSync(f, `export const a = '${sp('0900_123_4567')}'\n// ${M} invented value\nexport const b = '${sp('0917_000_0142')}'\n`)
      const r = run([f])
      expect(r.status).toBe(0)
      expect(r.stdout).toContain('no violations')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('explicit files: a +synthetic e-mail exits 0, the same address untagged exits 1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pii-tag-'))
    try {
      const f = join(dir, 'x.ts')
      writeFileSync(f, `export const a = '${em('vokan.zirel+synthetic', 'ph.mcd.com')}'\n`)
      const ok = run([f])
      expect(ok.status).toBe(0)
      expect(ok.stdout).toContain('no violations')
      writeFileSync(f, `export const a = '${em('vokan.zirel', 'ph.mcd.com')}'\n`)
      const red = run([f])
      expect(red.status).toBe(1)
      expect(red.stderr).toContain('[P email]')
      expect(red.stderr).not.toContain('vokan')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('explicit files: a data file is a Rule D finding', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pii-data-'))
    try {
      mkdirSync(join(dir, 'd'))
      const f = join(dir, 'd', 'sheet.xlsx')
      writeFileSync(f, 'PK')
      const r = run([f])
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('[D]')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
