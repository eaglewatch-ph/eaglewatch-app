import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// Retired-but-kept role `admin` (CLAUDE.md invariant #18): mergeAdminRoles() injects it for every
// admin tier today, so a literal 'admin' check in app code answers "is this person an admin?" only
// by accident of that injection. The day the injection stops, a super_admin / department_manager
// silently loses access. App code asks the TIER question (isAdminRole(roles) / ADMIN_TIER_ROLES);
// only RLS policies and the injection itself key on the literal.
//
// This ratchet blocks the literal shapes below in non-test .ts/.tsx under app/, lib/, components/
// and middleware.ts, and doubles as the inventory the conversion work walks. A site that genuinely
// needs the literal opts out IN PLACE, reason mandatory (same house shape as `// authz-ok: <why>`):
//
//   // admin-literal-ok: <why>   (on the offending line, or on the line directly above it)
//
// A bare `// admin-literal-ok` / `// admin-literal-ok:` does not exempt.
//
// Shapes (each scanned per line; the array form also across lines):
//   includes   .includes('admin')           — not .includes('super_admin')
//   hasRole    hasRole(<anything>, 'admin')
//   array      ['sa', 'admin'].includes(…)  — inline literal then .includes(. A `const X = [...'admin'...]`
//              used later is dataflow and deliberately out of scope.
//   equality   <role element> === 'admin'   — either operand order; ===, ==, !==, !=. The role element
//              is `r`, `role`, anything ending `.role`, or `roles[...]`. audience / source / minRole /
//              author_role / recorded_by_role are NOT role elements, so they never match.
// All four also match a call or comparison wrapped across lines (prettier does that), with '…', "…" or
// `…` quotes, and `'admin' as UserRole`. Comments never count as code; a `/* … */` before code on the same
// line does not hide the code.
//
// Narrow ON PURPOSE — shapes this ratchet deliberately does not cover, so nobody reads a green run as
// "no admin literal anywhere": `.indexOf('admin')` / `.has('admin')`; `.some((x) => x === 'admin')` with a
// parameter that is not `r`/`role`; `userRole` / `currentRole` / `viewerRole` / `actorRole === 'admin'` (a
// `\w*Role` suffix rule would also catch `minRole`); `const X = [... 'admin' ...]` used later (dataflow);
// `notifyByRoles(['admin'], …)` and other role-list arguments; `case 'admin':`; `[['a'], 'admin'].includes(x)`
// (the array form matches flat arrays only); a marker text inside a string literal.

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..')
const DIRS = ['app', 'lib', 'components']
const ROOT_FILES = ['middleware.ts']

function sourceFiles(): string[] {
  const files = DIRS.flatMap((dir) =>
    (readdirSync(join(ROOT, dir), { recursive: true }) as string[])
      .filter((f) => /\.tsx?$/.test(f) && !/(__tests__|\.test\.)/.test(f))
      .map((f) => join(dir, f)),
  )
  return [...files, ...ROOT_FILES.filter((f) => existsSync(join(ROOT, f)))]
}

const ADMIN = String.raw`['"\`]admin['"\`]`
// After the literal: a closing `,` / `)`, or a type assertion (`'admin' as UserRole`). NOT `+`.
const AFTER = String.raw`(?:[,)]|\s+(?:as|satisfies)\b)`
const EQ = String.raw`(?:===|!==|==|!=)`
const ROLE_ELEMENT =
  String.raw`(?:` +
  // bare `r` / `role`
  String.raw`(?<![\w$.])(?:r|role)(?![\w$])` +
  // `<chain>.role`, `x?.role`, `x!.role`, `fn().role`
  String.raw`|(?:(?<![\w$])(?:[A-Za-z_$][\w$]*[?!]*\.)+|\)[?!]*\.)role(?![\w$])` +
  // `roles[0]`, `p.roles[i]`, `roles?.[0]`
  String.raw`|(?<![\w$])(?:[A-Za-z_$][\w$]*[?!]*\.)*roles[?!]*\.?\[[^\]]*\]` +
  String.raw`)`

// All four run over the whole file with comments blanked, so a call that prettier wrapped across lines
// (`x.includes(\n  'admin',\n)`) is seen too; the hit is reported on the line the match STARTS on.
const INCLUDES_ADMIN = new RegExp(String.raw`\.includes\(\s*${ADMIN}\s*${AFTER}`, 'g')
// first argument: anything up to its top-level comma (nested calls up to two deep, so a second call on
// the same line cannot be mistaken for the argument list)
const HAS_ROLE_ADMIN = new RegExp(
  String.raw`\bhasRole\(\s*(?:[^(),;]|\((?:[^()]|\([^()]*\))*\))+,\s*${ADMIN}\s*${AFTER}`,
  'g',
)
const EQUALS_ADMIN = new RegExp(`${ROLE_ELEMENT}\\s*${EQ}\\s*${ADMIN}|${ADMIN}\\s*${EQ}\\s*${ROLE_ELEMENT}`, 'g')
const ARRAY_INCLUDES = new RegExp(String.raw`\[[^\[\]]*${ADMIN}[^\[\]]*\]\s*\.includes\(`, 'g')

// `// admin-literal-ok: <reason>` — or `/* … */` (JSX comment braces). The reason must start with a
// non-space character that is not the comment terminator, so a bare marker never exempts.
const MARKER = /(?:\/\/|\/\*)[ \t]*admin-literal-ok:[ \t]*(?!\*\/)(\S.*?)[ \t]*(?:\*\/)?\}?[ \t]*$/

type Kind = 'includes' | 'hasRole' | 'array' | 'equality'
interface Hit {
  line: number // 1-based line the match starts on
  endLine: number // line the match ends on (same as `line` for a one-line match)
  kind: Kind
}

// A line that is ONLY a comment (`// …`, `/* …`, `* …`, or a JSX `{/* … */}`). Only such a line can
// exempt the code below it: a trailing marker on a code line belongs to that line alone.
function isCommentOnlyLine(line: string): boolean {
  return /^\s*(?:\{\s*)?(?:\/\/|\/\*|\*)/.test(line)
}

// Replace every comment with spaces (newlines kept, so offsets and line numbers survive). Tracks string
// state so a `//` inside a string is not a comment; '…' and "…" end at the line break, which bounds the
// damage of a stray apostrophe in JSX text or a regex literal. Block-comment bodies are blanked whether
// or not their lines start with `*`; code after a closing `*/` on the same line stays visible.
function blankComments(text: string): string {
  const n = text.length
  let out = ''
  let copied = 0 // text[0, copied) is already in `out`
  let i = 0
  const blank = (from: number, to: number) => {
    out += text.slice(copied, from) + text.slice(from, to).replace(/[^\n]/g, ' ')
    copied = to
  }
  while (i < n) {
    const c = text[i]
    const d = text[i + 1]
    if (c === '/' && d === '/') {
      let j = text.indexOf('\n', i)
      if (j === -1) j = n
      blank(i, j)
      i = j
    } else if (c === '/' && d === '*') {
      let j = text.indexOf('*/', i + 2)
      j = j === -1 ? n : j + 2
      blank(i, j)
      i = j
    } else if (c === '"' || c === "'") {
      i++
      while (i < n && text[i] !== c && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1
      i++
    } else if (c === '`') {
      i++
      while (i < n && text[i] !== '`') i += text[i] === '\\' ? 2 : 1
      i++
    } else {
      i++
    }
  }
  return out + text.slice(copied)
}

function scanSource(text: string): Hit[] {
  // Every shape needs the quoted literal; most files never contain it, and this keeps the scan fast.
  if (!new RegExp(ADMIN).test(text)) return []
  const lines = text.split('\n')
  const code = blankComments(text)
  const lineStarts = [0]
  for (let k = 0; k < code.length; k++) if (code[k] === '\n') lineStarts.push(k + 1)
  const lineOf = (idx: number) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= idx) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }

  const hits = new Map<string, Hit>()
  // Index of the `)` closing the call whose `(` is at `open` (so a marker after a wrapped call's last line counts).
  const closeOf = (open: number) => {
    let depth = 0
    for (let k = open; k < code.length; k++) {
      if (code[k] === '(') depth++
      else if (code[k] === ')' && --depth === 0) return k
    }
    return open
  }
  const scan = (re: RegExp, kind: Kind) => {
    for (const m of code.matchAll(re)) {
      const line = lineOf(m.index)
      const open = kind === 'includes' || kind === 'hasRole' ? code.indexOf('(', m.index) : -1
      const endLine = lineOf(open >= 0 ? Math.max(closeOf(open), m.index + m[0].length - 1) : m.index + m[0].length - 1)
      const k = `${line}:${kind}`
      if (!hits.has(k)) hits.set(k, { line, endLine, kind })
    }
  }
  scan(INCLUDES_ADMIN, 'includes')
  scan(HAS_ROLE_ADMIN, 'hasRole')
  scan(EQUALS_ADMIN, 'equality')
  scan(ARRAY_INCLUDES, 'array')

  // The marker goes on the line the match starts on, or on a comment-ONLY line directly above it. A
  // multi-line match may also carry it on the line it ends on (`).includes(role) // admin-literal-ok: …`).
  const marked = (n: number) => MARKER.test(lines[n - 1] ?? '')
  const markedAbove = (n: number) => isCommentOnlyLine(lines[n - 2] ?? '') && marked(n - 1)
  const exempt = (h: Hit) => marked(h.line) || markedAbove(h.line) || marked(h.endLine)
  return [...hits.values()].filter((h) => !exempt(h)).sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind))
}

const flagged = (code: string): Kind[] => scanSource(code).map((h) => h.kind)

describe('admin role literal checks', () => {
  it('scans a realistic number of source files', () => {
    const files = sourceFiles()
    expect(files.length).toBeGreaterThan(500)
    expect(files).toContain('middleware.ts')
  })

  // A synchronous read of all of app/, components/ and lib/: ~0.27s alone, 14.5s in the load-55
  // full run of 2026-10-08 — disk + CPU contention, not this test's own work. Same reasoning and
  // limit as the sibling admin-pool-no-literal-contains test and SCAN_TIMEOUT_MS in
  // __tests__/rate-limit-enforcement.test.ts: only a hang should fail it.
  it('no app code checks for the literal admin role', { timeout: 60_000 }, () => {
    const offenders: string[] = []
    for (const f of sourceFiles()) {
      const text = readFileSync(join(ROOT, f), 'utf8')
      const lines = text.split('\n')
      for (const h of scanSource(text)) offenders.push(`${f}:${h.line}: ${lines[h.line - 1].trim()}`)
    }
    expect([...new Set(offenders)].sort()).toEqual([])
  })

  describe('fixtures: flagged', () => {
    it('.includes with either quote style', () => {
      expect(flagged(`const a = roles.includes('admin')`)).toEqual(['includes'])
      expect(flagged(`const a = roles.includes("admin")`)).toEqual(['includes'])
      expect(flagged(`const a = p?.roles?.includes( 'admin' )`)).toEqual(['includes'])
    })

    it('hasRole(<anything>, admin)', () => {
      expect(flagged(`if (hasRole(profile.roles, 'admin')) {}`)).toEqual(['hasRole'])
      expect(flagged(`if (hasRole(getRoles(user), "admin")) {}`)).toEqual(['hasRole'])
      expect(flagged(`if (!hasRole(roles ?? [], 'admin')) {}`)).toEqual(['hasRole'])
    })

    it('inline array literal containing admin, then .includes(', () => {
      expect(flagged(`if (['sa', 'supervisor', 'admin'].includes(r)) {}`)).toEqual(['array'])
      expect(flagged(`if (["admin", "sa"].includes(role)) {}`)).toEqual(['array'])
      expect(flagged(`const ok = ['admin'].includes(x)`)).toEqual(['array'])
    })

    it('array literal spread across lines', () => {
      expect(
        flagged(`const ok = [\n  'sa',\n  'admin',\n].includes(role)`),
      ).toEqual(['array'])
    })

    it('role element compared to admin, both operand orders and all four operators', () => {
      expect(flagged(`if (r === 'admin') {}`)).toEqual(['equality'])
      expect(flagged(`if (role === 'admin') {}`)).toEqual(['equality'])
      expect(flagged(`if (profile.role === 'admin') {}`)).toEqual(['equality'])
      expect(flagged(`if (profile?.role === "admin") {}`)).toEqual(['equality'])
      expect(flagged(`if (a.b.role !== 'admin') {}`)).toEqual(['equality'])
      expect(flagged(`if (row.role == 'admin') {}`)).toEqual(['equality'])
      expect(flagged(`if (row.role != 'admin') {}`)).toEqual(['equality'])
      expect(flagged(`if (roles[0] === 'admin') {}`)).toEqual(['equality'])
      expect(flagged(`if (p.roles[i] === 'admin') {}`)).toEqual(['equality'])
      expect(flagged(`if (getUser().role === 'admin') {}`)).toEqual(['equality'])
      expect(flagged(`if ('admin' === r) {}`)).toEqual(['equality'])
      expect(flagged(`if ('admin' !== profile.role) {}`)).toEqual(['equality'])
      expect(flagged(`if ("admin" == roles[0]) {}`)).toEqual(['equality'])
    })

    it('a marker without a reason does not exempt', () => {
      expect(flagged(`roles.includes('admin') // admin-literal-ok`)).toEqual(['includes'])
      expect(flagged(`roles.includes('admin') // admin-literal-ok:`)).toEqual(['includes'])
      expect(flagged(`roles.includes('admin') // admin-literal-ok:   `)).toEqual(['includes'])
      expect(flagged(`// admin-literal-ok\nroles.includes('admin')`)).toEqual(['includes'])
      expect(flagged(`// admin-literal-ok:\nroles.includes('admin')`)).toEqual(['includes'])
      expect(flagged(`{/* admin-literal-ok: */} roles.includes('admin')`)).toEqual(['includes'])
    })

    it('multi-line calls, as prettier wraps them', () => {
      expect(flagged(`x.includes(\n  'admin',\n)`)).toEqual(['includes'])
      expect(flagged(`const a = roles.includes(\n  "admin"\n)`)).toEqual(['includes'])
      expect(flagged(`if (hasRole(\n  roles,\n  'admin',\n)) {}`)).toEqual(['hasRole'])
      expect(flagged(`if (hasRole(\n  getRoles(user, 1),\n  'admin',\n)) {}`)).toEqual(['hasRole'])
      expect(flagged(`const ok = a.role ===\n  'admin'`)).toEqual(['equality'])
      expect(flagged(`const ok = (\n  'admin' !==\n  profile.role\n)`)).toEqual(['equality'])
      // reported on the line the match starts on
      expect(scanSource(`a()\nb(\n  x.includes(\n    'admin',\n  ))`).map((h) => h.line)).toEqual([3])
      expect(scanSource(`a()\nhasRole(\n  roles,\n  'admin',\n)`).map((h) => h.line)).toEqual([2])
    })

    it('template-literal quotes and type assertions', () => {
      expect(flagged('roles.includes(`admin`)')).toEqual(['includes'])
      expect(flagged(`roles.includes('admin' as UserRole)`)).toEqual(['includes'])
      expect(flagged(`hasRole(roles, 'admin' as const)`)).toEqual(['hasRole'])
      expect(flagged('if (role === `admin`) {}')).toEqual(['equality'])
      expect(flagged('if ([`sa`, `admin`].includes(r)) {}')).toEqual(['array'])
    })

    it('code after a closing block comment on the same line is still scanned', () => {
      expect(flagged(`/* note */ roles.includes('admin')`)).toEqual(['includes'])
      expect(flagged(`{/* note */} <b>{roles.includes('admin')}</b>`)).toEqual(['includes'])
    })

    it('a marker on the previous CODE line does not exempt the next line', () => {
      expect(flagged(`foo() // admin-literal-ok: other\nroles.includes('admin')`)).toEqual(['includes'])
      expect(
        flagged(
          `const a = x.includes('admin') // admin-literal-ok: a\nconst b = y.includes('admin')\nconst c = z.includes('admin') // admin-literal-ok: c`,
        ),
      ).toEqual(['includes'])
      expect(scanSource(`const a = x.includes('admin') // admin-literal-ok: a\nconst b = y.includes('admin')`).map((h) => h.line)).toEqual([2])
    })

    it('a marker two lines up does not exempt', () => {
      expect(flagged(`// admin-literal-ok: because\n\nroles.includes('admin')`)).toEqual(['includes'])
    })
  })

  describe('fixtures: not flagged', () => {
    it('the tier helper and look-alike roles', () => {
      expect(flagged(`if (isAdminRole(roles)) {}`)).toEqual([])
      expect(flagged(`roles.includes('super_admin')`)).toEqual([])
      expect(flagged(`roles.includes('admin_assistant')`)).toEqual([])
      expect(flagged(`names.includes('admin' + suffix)`)).toEqual([])
      expect(flagged(`hasRole(roles, 'super_admin')`)).toEqual([])
      // a second call on the same line is not hasRole's argument list
      expect(flagged(`if (hasRole(roles, 'sa') && other(b, 'admin')) {}`)).toEqual([])
      expect(flagged(`['super_admin', 'department_manager'].includes(role)`)).toEqual([])
      expect(flagged(`if (role === 'super_admin') {}`)).toEqual([])
    })

    it('non-role enums that happen to hold admin', () => {
      expect(flagged(`if (audience === 'admin') {}`)).toEqual([])
      expect(flagged(`if (row.source === 'admin') {}`)).toEqual([])
      expect(flagged(`if (minRole === 'admin') {}`)).toEqual([])
      expect(flagged(`if (row.author_role === 'admin') {}`)).toEqual([])
      expect(flagged(`if (row.recorded_by_role !== 'admin') {}`)).toEqual([])
      expect(flagged(`if ('admin' === audience) {}`)).toEqual([])
      expect(flagged(`if (x.userRole === 'admin') {}`)).toEqual([])
      expect(flagged(`if (rows === 'admin') {}`)).toEqual([])
      expect(flagged(`if (roleLabel === 'admin') {}`)).toEqual([])
    })

    it('an array of admin that is not immediately .includes()d (dataflow is out of scope)', () => {
      expect(flagged(`const ROLES = ['sa', 'admin']`)).toEqual([])
      expect(flagged(`const ok = ROLES.includes(role)`)).toEqual([])
      expect(flagged(`const t = ['sa', 'admin'].map(x => x)`)).toEqual([])
    })

    it('a marker with a reason, on the line or directly above', () => {
      expect(flagged(`roles.includes('admin') // admin-literal-ok: RLS mirror, matches the policy text`)).toEqual([])
      expect(flagged(`// admin-literal-ok: RLS mirror\nroles.includes('admin')`)).toEqual([])
      expect(flagged(`{/* admin-literal-ok: legacy badge */}\nr === 'admin'`)).toEqual([])
      expect(flagged(`const ok = [\n  'sa',\n  'admin',\n].includes(role) // admin-literal-ok: why`)).toEqual([])
      expect(flagged(`// admin-literal-ok: why\nconst ok = ['sa', 'admin'].includes(role)`)).toEqual([])
      expect(flagged(`/* admin-literal-ok: why */\nroles.includes('admin')`)).toEqual([])
      expect(flagged(`// admin-literal-ok: wrapped\nx.includes(\n  'admin',\n)`)).toEqual([])
      expect(flagged(`// admin-literal-ok: wrapped\nhasRole(\n  roles,\n  'admin',\n)`)).toEqual([])
      expect(flagged(`hasRole(\n  roles,\n  'admin',\n) // admin-literal-ok: marker on the closing line`)).toEqual([])
    })

    it('comments that merely mention the shape', () => {
      expect(flagged(`isAdmin: boolean // legacy: roles.includes('admin')`)).toEqual([])
      expect(flagged(`const x = 1 // r === 'admin' was the old check`)).toEqual([])
      expect(flagged(`// do not write roles.includes('admin') here`)).toEqual([])
      expect(flagged(`/**\n * r === 'admin' is the old shape\n */`)).toEqual([])
      // block-comment body without a leading star
      expect(flagged(`/*\n  roles.includes('admin')\n*/`)).toEqual([])
      // a // inside a string is not a comment
      expect(flagged(`const u = 'https://x.y'; roles.includes('admin')`)).toEqual(['includes'])
    })
  })
})
