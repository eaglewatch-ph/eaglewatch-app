import { describe, it, expect } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// A deactivated / pending / rejected profile keeps its stored roles, and middleware skips its status check while
// the 60s profile cookie is warm. So a role gate that reads `getMyProfile()`'s `.roles` directly still admits a
// deactivated admin (R5-B1). App code reads roles through activeRoles(profile) / getMyActiveRoles() in
// lib/auth.ts, which return [] unless profile.status === 'active'.
//
// This ratchet blocks, in non-test .ts/.tsx under app/, lib/, components/ and middleware.ts, a `.roles` read off:
//   inline      (await getMyProfile())?.roles
//   bound       a name bound from `await getMyProfile()` — `const p = await getMyProfile()`, `p = await getMyProfile()`
//               (no declaration: `let p; p = …`), `const p = (await getMyProfile()) ?? {…}` / `(await getMyProfile())!`, or
//               the same position in `const [a, p] = await Promise.all([…, getMyProfile()])` — then `p.roles` / `p?.roles`
//   destructured an object pattern naming `roles` taken from the call, its Promise.all slot, or a bound name —
//               `const { roles } = (await getMyProfile()) ?? {…}`, `const [, { roles }] = await Promise.all([x(), getMyProfile()])`,
//               `const p = await getMyProfile()` then `const { roles } = p ?? {…}`
//   the second reader getMyProfileRead() (same row, wrapped as `{ profile, readFailed }`): `.profile.roles` off the call or a
//               name bound from it — `(await getMyProfileRead()).profile?.roles`, `const r = await getMyProfileRead()` then
//               `r.profile.roles`, `const { profile } = await getMyProfileRead()` then `profile?.roles`
//   every PROFILE-VALUED SOURCE gets both rules (a plain binding is a profile name; an object pattern naming roles is a hit):
//               `await getMyProfile()`, `(await getMyProfileRead()).profile`, `<read name>.profile`, a bound profile name —
//               `const { roles } = r.profile!`, `const p = r.profile` then `p?.roles`,
//               `const { roles } = (await getMyProfileRead()).profile ?? { roles: [] }`, the same via a Promise.all slot
// The second rule covers a DIRECT read of the profiles table: any `from('profiles')` chain whose `.select(...)` column
// list names `roles` but not `status` (single-line or multi-line chain, extra columns, an alias `r:roles`). A row read
// without its status cannot tell an active account from a deactivated one, so a caller's own row is read as
// `select('roles, status')` and its roles taken through activeRolesOf(row) (lib/roles.ts) or activeRoles(profile) (lib/auth.ts).
//   - a select string the detector cannot read (a variable, a template with `${…}`, a concatenation) is flagged too
//   - a chain that filters `.eq('status', 'active')` is not flagged: every row it returns is active already
//   - `select('*')` is OUT OF SCOPE: it carries status, but this rule cannot see what the code does with the row; no site
//     reads roles from a `*` select today
// A read of ANOTHER user's row (a target being edited, a recipient / approver list, a directory, an audit snapshot) is not a
// gate on the caller, but it is flagged all the same so each one is a visible, reasoned decision.
//
// A site that genuinely needs the stored roles (e.g. a target user's row) opts out IN PLACE, reason mandatory:
//
//   // profile-roles-ok: <why>   (on the offending line, or on the comment-only line directly above it)
//
// For the second rule the offending line is the `.select(` line or the `from('profiles')` line of the chain.
//
// Narrow ON PURPOSE: a profile passed through a helper or a parameter (`f(profile)` then `profile.roles` in f), a
// `.then()` chain, and a `profiles(roles)` embed inside another table's select are dataflow / other reads and out of scope.
//
// Deliberate NON-GOALS (ruled out, not oversights; reviews should not re-raise them):
//   - an alias of a bound name: `const me = p` then `me.roles`
//   - a profile behind an operator: `x ?? profile` (so `const { roles } = other ?? profile` is not flagged)
//   - bracket access: `p['roles']`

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

const MARKER = /(?:\/\/|\/\*)[ \t]*profile-roles-ok:[ \t]*(?!\*\/)(\S.*?)[ \t]*(?:\*\/)?\}?[ \t]*$/
const isCommentOnlyLine = (line: string) => /^\s*(?:\{\s*)?(?:\/\/|\/\*|\*)/.test(line)

// Replace every comment with spaces (newlines kept so line numbers survive); string state tracked so a `//` inside
// a string is not a comment.
function blankComments(text: string): string {
  const n = text.length
  let out = ''
  let copied = 0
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

// Split on top-level commas (depth counted over ()[]{}), so `[a(1, 2), b]` yields two elements.
function splitTopLevel(s: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let k = 0; k < s.length; k++) {
    const ch = s[k]
    if ('([{'.includes(ch)) depth++
    else if (')]}'.includes(ch)) depth--
    else if (ch === ',' && depth === 0) {
      parts.push(s.slice(start, k))
      start = k + 1
    }
  }
  parts.push(s.slice(start))
  return parts.map((p) => p.trim())
}

// Index of the bracket closing the one at `open`.
function closeOf(code: string, open: number): number {
  let depth = 0
  for (let k = open; k < code.length; k++) {
    if ('([{'.includes(code[k])) depth++
    else if (')]}'.includes(code[k]) && --depth === 0) return k
  }
  return -1
}

// An object pattern that names `roles` as a key: `{ roles }`, `{ id, roles: r }`, `{ roles = [] }`.
const patternNamesRoles = (pattern: string) => /(?:^|[{,\s])roles\s*(?=[,:=}]|$)/.test(pattern)

const AWAIT_PROFILE = String.raw`\(?\s*await\s+getMyProfile\s*\(\s*\)`
const AWAIT_READ = String.raw`\(?\s*await\s+getMyProfileRead\s*\(\s*\)`
const IDENT = String.raw`[A-Za-z_$][\w$]*`
const esc = (name: string) => name.replace(/\$/g, '\\$')
// Not followed by a member access / call (`p.x`, `p?.x`, `p(`): the whole value is what is being destructured.
const WHOLE = String.raw`(?![\w$(]|\??\.)`
// A getMyProfileRead() result that is not itself member-accessed: `(await …).profile` is a profile source, not a read.
const READ_WHOLE = String.raw`(?!\s*\)?[?!]*\s*\.)`

// The `{ … }` of an object pattern, one level of nesting allowed (`{ profile: { roles } }`), no `;`.
const OBJ_PATTERN = String.raw`\{((?:[^{};]|\{[^{}]*\})*)\}`

// What an object pattern taken from a getMyProfileRead() result does with its `profile` key: a nested pattern that
// names roles (`{ profile: { roles } }`) is a read at once; otherwise `profile` / `profile: p` binds a profile name.
function readPattern(body: string): { rolesRead: boolean; name?: string } {
  const nested = /(?<![\w$])profile\s*:\s*(\{[^{}]*\})/.exec(body)
  if (nested) return { rolesRead: patternNamesRoles(nested[1]) }
  const m = new RegExp(String.raw`(?<![\w$])profile(?![\w$])\s*(?::\s*(${IDENT}))?`).exec(body)
  return { rolesRead: false, name: m ? (m[1] ?? 'profile') : undefined }
}

// Names bound to a MyProfile (`profiles`) and to a MyProfileRead (`reads`, whose `.profile` is the MyProfile), plus the
// indexes of destructurings that name roles straight off a profile-valued source.
//
// One "profile-valued source" list drives both rules, so a new spelling is added once, not per rule:
//   await getMyProfile()  |  (await getMyProfileRead()).profile  |  <read name>.profile  |  <profile name>
// (each allows `?.`, `!`, parentheses and a `?? …` fallback). A plain binding from a source adds the name to `profiles`
// (a bare profile name is not a binding source: `const me = p` is an alias, a deliberate non-goal); an object pattern
// that names `roles` taken from any source is a hit; a `.roles` member read off a profile name is a hit (scanSource).
function analyse(code: string): { profiles: Set<string>; reads: Set<string>; hits: number[] } {
  const profiles = new Set<string>()
  const reads = new Set<string>()
  const hits: number[] = []

  // Anchored on the declaration keyword so an earlier `ident:` (an object key, a typed parameter, a type argument)
  // cannot hijack the match; the optional type annotation stops at a newline so it cannot run across statements.
  // `reassigned` is the declaration-less form (`let p; p = await …`): no annotation is possible there, and the lookbehind
  // keeps `a.b = await …` (a member) out.
  const declared = (src: string) =>
    new RegExp(String.raw`\b(?:const|let|var)\s+(${IDENT})\s*(?::[^=;\n]+)?=\s*(?:${src})`, 'g')
  const reassigned = (src: string) => new RegExp(String.raw`(?<![\w$.])(${IDENT})\s*=(?!=)\s*(?:${src})`, 'g')
  const bindFrom = (src: string, into: Set<string>) => {
    for (const re of [declared(src), reassigned(src)]) for (const m of code.matchAll(re)) into.add(m[1])
  }
  const patternFrom = (src: string) =>
    new RegExp(String.raw`${OBJ_PATTERN}\s*(?::[^=;\n]+)?=\s*(?:${src})`, 'g')
  const nameSrc = (names: Iterable<string>, tail: string) => [...names].map((n) => String.raw`\(?\s*${esc(n)}${tail}`)

  const READ_CALL = `${AWAIT_READ}${READ_WHOLE}`
  bindFrom(AWAIT_PROFILE, profiles)
  bindFrom(READ_CALL, reads)

  // const [a, b, profile] = await Promise.all([x(), y(), getMyProfile()]): the target in a call's slot is bound to it.
  for (const m of code.matchAll(/\b(?:const|let|var)\s*\[([^\]]*)\]\s*=\s*await\s+Promise\.all\s*\(\s*\[/g)) {
    const open = m.index + m[0].length - 1
    const close = closeOf(code, open)
    if (close < 0) continue
    const targets = splitTopLevel(m[1])
    splitTopLevel(code.slice(open + 1, close)).forEach((call, idx) => {
      const target = targets[idx]
      if (!target) return
      const isProfile = /^getMyProfile\s*\(\s*\)$/.test(call)
      const isRead = /^getMyProfileRead\s*\(\s*\)$/.test(call)
      if (!isProfile && !isRead) return
      if (new RegExp(`^${IDENT}$`).test(target)) (isProfile ? profiles : reads).add(target)
      else if (target.startsWith('{')) {
        // `{ roles }` from getMyProfile(); `{ profile }` / `{ profile: { roles } }` from getMyProfileRead().
        if (isProfile) {
          if (patternNamesRoles(target)) hits.push(m.index)
        } else {
          const r = readPattern(target)
          if (r.rolesRead) hits.push(m.index)
          else if (r.name) profiles.add(r.name)
        }
      }
    })
  }

  // Read-valued sources (`await getMyProfileRead()`, a read name): an object pattern takes its `profile` key —
  // `const { profile } = …`, `const { profile: p } = …`, `const { profile: { roles } } = …`.
  for (const m of code.matchAll(patternFrom([READ_CALL, ...nameSrc(reads, WHOLE)].join('|')))) {
    const r = readPattern(m[1])
    if (r.rolesRead) hits.push(m.index)
    else if (r.name) profiles.add(r.name)
  }

  // Profile-valued sources. Binding sources (a plain name bound from them joins `profiles`):
  //   await getMyProfile() / (await getMyProfileRead()).profile / <read name>.profile — `?.` `!` parens `?? …` allowed,
  //   but not a member read of the profile (`r.profile?.status` is a field, not the profile).
  const PROFILE_WHOLE = String.raw`(?![\w$]|[?!]*\s*\.)`
  const bindingSources = [
    AWAIT_PROFILE,
    String.raw`${AWAIT_READ}\s*\)[?!]*\s*\.\s*profile${PROFILE_WHOLE}`,
    ...nameSrc(reads, String.raw`\s*\)?[?!]*\s*\.\s*profile${PROFILE_WHOLE}`),
  ]
  bindFrom(bindingSources.join('|'), profiles)
  // Destructuring sources: the binding sources plus an already-bound profile name (`const { roles } = p ?? { roles: [] }`).
  for (const m of code.matchAll(patternFrom([...bindingSources, ...nameSrc(profiles, WHOLE)].join('|')))) {
    if (patternNamesRoles(m[1])) hits.push(m.index)
  }
  return { profiles, reads, hits }
}

interface Hit { line: number }

function scanSource(text: string): Hit[] {
  if (!text.includes('getMyProfile')) return []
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
  const found = new Set<number>()
  const { profiles, reads, hits } = analyse(code)
  for (const m of code.matchAll(/getMyProfile\s*\(\s*\)\s*\)[?!]*\s*\.\s*roles\b/g)) found.add(lineOf(m.index))
  for (const m of code.matchAll(/getMyProfileRead\s*\(\s*\)\s*\)[?!]*\s*\.\s*profile[?!]*\s*\.\s*roles\b/g)) found.add(lineOf(m.index))
  for (const idx of hits) found.add(lineOf(idx))
  for (const name of profiles) {
    const re = new RegExp(String.raw`(?<![\w$.])${esc(name)}[?!]*\s*\.\s*roles\b`, 'g')
    for (const m of code.matchAll(re)) found.add(lineOf(m.index))
  }
  for (const name of reads) {
    const re = new RegExp(String.raw`(?<![\w$.])${esc(name)}[?!]*\s*\.\s*profile[?!]*\s*\.\s*roles\b`, 'g')
    for (const m of code.matchAll(re)) found.add(lineOf(m.index))
  }
  const marked = (n: number) => MARKER.test(lines[n - 1] ?? '')
  const markedAbove = (n: number) => isCommentOnlyLine(lines[n - 2] ?? '') && marked(n - 1)
  return [...found].filter((l) => !(marked(l) || markedAbove(l))).sort((a, b) => a - b).map((line) => ({ line }))
}

const flagged = (code: string): number[] => scanSource(code).map((h) => h.line)

// ── Rule 2: a direct from('profiles') select that names roles without status ────────────────────────────────────────
// Index of the bracket closing the one at `open`, string-aware (a paren inside a quoted select string is not a bracket).
function closeOfStr(code: string, open: number): number {
  let depth = 0
  for (let k = open; k < code.length; k++) {
    const c = code[k]
    if (c === "'" || c === '"' || c === '`') {
      k++
      while (k < code.length && code[k] !== c) k += code[k] === '\\' ? 2 : 1
    } else if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c) && --depth === 0) return k
  }
  return -1
}

// The first argument of a call's argument text: up to the first comma outside quotes and brackets.
function firstArgument(args: string): string {
  let depth = 0
  for (let k = 0; k < args.length; k++) {
    const c = args[k]
    if (c === "'" || c === '"' || c === '`') {
      k++
      while (k < args.length && args[k] !== c) k += args[k] === '\\' ? 2 : 1
    } else if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) depth--
    else if (c === ',' && depth === 0) return args.slice(0, k).trim()
  }
  return args.trim()
}

// The text of a select argument when it is a plain string literal the detector can read, else null.
function plainStringValue(arg: string): string | null {
  const m = /^'([^'\\\n]*)'$/.exec(arg) ?? /^"([^"\\\n]*)"$/.exec(arg) ?? /^`([^`$\\]*)`$/.exec(arg)
  return m ? m[1] : null
}

// Top-level column names of a select string (aliases and embeds resolved to their leading name).
function selectColumns(list: string): string[] {
  return splitTopLevel(list).map((col) => col.replace(/^\s*[A-Za-z_]\w*\s*:(?!:)\s*/, '').trim())
}
const namesColumn = (cols: string[], name: string) => cols.some((c) => new RegExp(`^${name}(?![\\w])`).test(c))

const FROM_PROFILES = /\bfrom\(\s*(['"`])profiles\1\s*,?\s*\)/g
// Sticky (matched AT lastIndex over the whole text): no fixed look-ahead window, so any amount of whitespace / blanked comments
// between two chain calls is followed.
const CHAIN_CALL = /\s*\??\.\s*([A-Za-z_]\w*)\s*(?:<[^()]*>)?\s*\(/y
const WRITE_CALLS = new Set(['insert', 'update', 'upsert', 'delete'])
const STATUS_ACTIVE = /^\s*(['"])status\1\s*,\s*(['"])active\2\s*$/

function scanProfileSelects(text: string): Hit[] {
  if (!text.includes('profiles')) return []
  const lines = text.split('\n')
  const code = blankComments(text)
  const lineOf = (idx: number) => code.slice(0, idx).split('\n').length
  const marked = (n: number) => MARKER.test(lines[n - 1] ?? '')
  const okAt = (n: number) => marked(n) || (isCommentOnlyLine(lines[n - 2] ?? '') && marked(n - 1))
  const found = new Set<number>()
  for (const m of code.matchAll(FROM_PROFILES)) {
    let pos = m.index + m[0].length
    let select: { arg: string; at: number } | null = null
    let activeOnly = false
    let writes = false
    for (;;) {
      CHAIN_CALL.lastIndex = pos
      const call = CHAIN_CALL.exec(code)
      if (!call) break
      const open = pos + call[0].length - 1
      const close = closeOfStr(code, open)
      if (close < 0) break
      const arg = code.slice(open + 1, close).trim()
      // select(columns, { count, head }): the column list is the first argument
      if (call[1] === 'select' && !select) select = { arg: firstArgument(arg), at: open }
      if (call[1] === 'eq' && STATUS_ACTIVE.test(arg)) activeOnly = true
      if (WRITE_CALLS.has(call[1])) writes = true
      pos = close + 1
    }
    if (!select && !writes) {
      // The chain never reached a select and is not a write: a cast `(sb.from('profiles') as any).select(…)`, a builder held in a
      // variable, … The scanner cannot tell what is read, so it fails loud instead of passing: convert the read, or say why.
      if (!okAt(lineOf(m.index))) found.add(lineOf(m.index))
      continue
    }
    if (!select || activeOnly) continue
    const literal = plainStringValue(select.arg)
    if (literal !== null) {
      const cols = selectColumns(literal)
      if (!namesColumn(cols, 'roles') || namesColumn(cols, 'status')) continue
    } else if (select.arg === '') continue // an update(...).select() that returns everything written: not a column list
    const selectLine = lineOf(select.at)
    const fromLine = lineOf(m.index)
    if (okAt(selectLine) || okAt(fromLine)) continue
    found.add(selectLine)
  }
  return [...found].sort((a, b) => a - b).map((line) => ({ line }))
}

const flaggedSelects = (code: string): number[] => scanProfileSelects(code).map((h) => h.line)

describe('getMyProfile().roles read ratchet', () => {
  it('scans a realistic number of source files', () => {
    expect(sourceFiles().length).toBeGreaterThan(500)
  })

  // Same synchronous full-tree read as the sibling admin-role-no-literal-check ratchet: only a hang should fail it.
  it('no app code reads the stored roles off getMyProfile() outside activeRoles', { timeout: 60_000 }, () => {
    const offenders: string[] = []
    for (const f of sourceFiles()) {
      const text = readFileSync(join(ROOT, f), 'utf8')
      const lines = text.split('\n')
      for (const h of scanSource(text)) offenders.push(`${f}:${h.line}: ${lines[h.line - 1].trim()}`)
    }
    expect(offenders.sort()).toEqual([])
  })

  it('no direct from(\'profiles\') select names roles without status (or says why)', { timeout: 60_000 }, () => {
    const offenders: string[] = []
    for (const f of sourceFiles()) {
      const text = readFileSync(join(ROOT, f), 'utf8')
      const lines = text.split('\n')
      for (const h of scanProfileSelects(text)) offenders.push(`${f}:${h.line}: ${lines[h.line - 1].trim()}`)
    }
    expect(offenders.sort()).toEqual([])
  })

  describe('fixtures: flagged', () => {
    it('an inline read', () => {
      expect(flagged(`const roles = (await getMyProfile())?.roles ?? []`)).toEqual([1])
      expect(flagged(`const roles = (await getMyProfile()).roles`)).toEqual([1])
      expect(flagged(`const r = (await getMyProfile())!\n  .roles`)).toEqual([1])
    })
    it('a name bound from the call', () => {
      expect(flagged(`const profile = await getMyProfile()\nif (!isAdminRole(profile?.roles)) {}`)).toEqual([2])
      expect(flagged(`const me = await getMyProfile()\nconst r = me!.roles`)).toEqual([2])
      expect(flagged(`let p: MyProfile | null = await getMyProfile()\np.roles`)).toEqual([2])
    })
    it('a name bound by a declaration-less reassignment', () => {
      expect(flagged(`let p\np = await getMyProfile()\nuse(p.roles)`)).toEqual([3])
      expect(flagged(`let p: MyProfile | null\np = await getMyProfile()\nuse(p?.roles)`)).toEqual([3])
    })
    it('a name bound from a parenthesised or fallback-wrapped call', () => {
      expect(flagged(`const p = (await getMyProfile()) ?? EMPTY\nuse(p.roles)`)).toEqual([2])
      expect(flagged(`const p = (await getMyProfile())!\nuse(p.roles)`)).toEqual([2])
    })
    it('a destructuring that names roles', () => {
      expect(flagged(`const { roles } = (await getMyProfile()) ?? { roles: [] }`)).toEqual([1])
      expect(flagged(`const { roles } = (await getMyProfile())!`)).toEqual([1])
      expect(flagged(`const { id, roles: mine } = await getMyProfile()`)).toEqual([1])
      expect(flagged(`const { roles = [] } = (await getMyProfile()) ?? {}`)).toEqual([1])
      expect(flagged(`let roles\n;({ roles } = (await getMyProfile())!)`)).toEqual([2])
    })
    it('a destructuring of the Promise.all slot that names roles', () => {
      expect(flagged(`const [, { roles }] = await Promise.all([x(), getMyProfile()])`)).toEqual([1])
      expect(
        flagged(`const [emp, { id, roles: r }] = await Promise.all([\n  getMyEmployeeId(),\n  getMyProfile(),\n])`),
      ).toEqual([1])
    })
    it('a two-step destructuring off a bound name', () => {
      expect(flagged(`const profile = await getMyProfile()\nconst { roles } = profile ?? { roles: [] }`)).toEqual([2])
      expect(flagged(`const profile = await getMyProfile()\nconst { id, roles: mine } = profile!`)).toEqual([2])
      expect(flagged(`let p\np = await getMyProfile()\nconst { roles = [] } = (p)`)).toEqual([3])
      expect(flagged(`const profile = await getMyProfile()\nconst {\n  roles,\n} = profile`)).toEqual([2])
    })
    it('getMyProfileRead(): an inline or bound .profile.roles', () => {
      expect(flagged(`const roles = (await getMyProfileRead()).profile?.roles ?? []`)).toEqual([1])
      expect(flagged(`const r = await getMyProfileRead()\nuse(r.profile.roles)`)).toEqual([2])
      expect(flagged(`const r = await getMyProfileRead()\nuse(r?.profile?.roles)`)).toEqual([2])
      expect(flagged(`let r\nr = await getMyProfileRead()\nuse(r.profile!.roles)`)).toEqual([3])
      expect(flagged(`const p = (await getMyProfileRead()).profile\nuse(p?.roles)`)).toEqual([2])
    })
    it('getMyProfileRead(): a destructured profile', () => {
      expect(flagged(`const { profile } = await getMyProfileRead()\nisAdminRole(profile?.roles)`)).toEqual([2])
      expect(flagged(`const { profile: me, readFailed } = await getMyProfileRead()\nuse(me.roles)`)).toEqual([2])
      expect(flagged(`const { profile = null } = await getMyProfileRead()\nuse(profile?.roles)`)).toEqual([2])
      expect(flagged(`const r = await getMyProfileRead()\nconst { profile } = r\nuse(profile.roles)`)).toEqual([3])
      expect(flagged(`const { profile: { roles } } = await getMyProfileRead()`)).toEqual([1])
      expect(flagged(`const { profile } = await getMyProfileRead()\nconst { roles } = profile ?? { roles: [] }`)).toEqual([2])
    })
    it('getMyProfileRead(): the same slot of Promise.all', () => {
      expect(flagged(`const [emp, r] = await Promise.all([f(), getMyProfileRead()])\nr.profile?.roles`)).toEqual([2])
      expect(flagged(`const [emp, { profile }] = await Promise.all([f(), getMyProfileRead()])\nprofile?.roles`)).toEqual([2])
    })
    it('getMyProfileRead(): roles taken from a bound result\'s .profile (R4-B1)', () => {
      expect(flagged(`const r = await getMyProfileRead()\nconst { roles } = r.profile!\nreturn isAdminRole(roles)`)).toEqual([2])
      expect(flagged(`const r = await getMyProfileRead()\nconst { id, roles: mine } = r?.profile`)).toEqual([2])
      expect(flagged(`let r\nr = await getMyProfileRead()\nconst { roles = [] } = (r).profile`)).toEqual([3])
    })
    it('getMyProfileRead(): a name bound from a bound result\'s .profile (R4-F1 A)', () => {
      expect(flagged(`const r = await getMyProfileRead()\nconst p = r.profile\nuse(p?.roles)`)).toEqual([3])
      expect(flagged(`const r = await getMyProfileRead()\nif (r.readFailed) return\nconst p = r.profile!\nuse(p.roles)`)).toEqual([4])
      expect(flagged(`const r = await getMyProfileRead()\nconst p = r.profile ?? EMPTY\nconst { roles } = p`)).toEqual([3])
      expect(flagged(`let p\nlet r = await getMyProfileRead()\np = r?.profile\nuse(p?.roles)`)).toEqual([4])
    })
    it('getMyProfileRead(): destructuring roles straight off the call\'s .profile (R4-F1 B)', () => {
      expect(flagged(`const { roles } = (await getMyProfileRead()).profile ?? { roles: [] }`)).toEqual([1])
      expect(flagged(`const { roles } = (await getMyProfileRead()).profile!`)).toEqual([1])
      expect(flagged(`const { id, roles: mine } = (await getMyProfileRead())?.profile`)).toEqual([1])
    })
    it('getMyProfileRead(): the same spellings through a Promise.all slot', () => {
      expect(
        flagged(`const [emp, r] = await Promise.all([f(), getMyProfileRead()])\nconst { roles } = r.profile!`),
      ).toEqual([2])
      expect(
        flagged(`const [emp, r] = await Promise.all([f(), getMyProfileRead()])\nconst p = r.profile\nuse(p?.roles)`),
      ).toEqual([3])
      expect(
        flagged(`const [emp, r] = await Promise.all([f(), getMyProfileRead()])\nconst { roles } = r.profile ?? { roles: [] }`),
      ).toEqual([2])
    })
    it('a name bound from the same slot of Promise.all', () => {
      expect(
        flagged(`const [emp, profile] = await Promise.all([\n  getMyEmployeeId(),\n  getMyProfile(),\n])\nuse(profile?.roles)`),
      ).toEqual([5])
      expect(
        flagged(`const [a, b, who] = await Promise.all([f(1, 2), g(), getMyProfile()])\nwho.roles`),
      ).toEqual([2])
    })
  })

  describe('fixtures: not flagged', () => {
    it('activeRoles / getMyActiveRoles and other fields', () => {
      expect(flagged(`const roles = activeRoles(await getMyProfile())`)).toEqual([])
      expect(flagged(`const profile = await getMyProfile()\nconst roles = activeRoles(profile)`)).toEqual([])
      expect(flagged(`const profile = await getMyProfile()\nuse(profile?.status, profile.email)`)).toEqual([])
    })
    it('a different slot of Promise.all, or an unrelated variable named roles', () => {
      expect(flagged(`const [profile, other] = await Promise.all([getMyProfile(), load()])\nother.roles`)).toEqual([])
      expect(flagged(`const profile = await getMyProfile()\nrow.profile.roles`)).toEqual([])
    })
    it('a destructuring that does not name roles, or another slot / source', () => {
      expect(flagged(`const { status, email } = (await getMyProfile())!`)).toEqual([])
      expect(flagged(`const { roles } = await loadOther()\nconst p = await getMyProfile()`)).toEqual([])
      expect(flagged(`const [{ roles }, p] = await Promise.all([load(), getMyProfile()])`)).toEqual([])
      expect(flagged(`const { status, roleName } = await getMyProfile()`)).toEqual([])
    })
    it('a bound name is not hijacked by an earlier `ident:` (object key, typed parameter)', () => {
      expect(flagged(`if (!user) return { ok: false, error: 'x' }\nconst profile = await getMyProfile()\nuse(profile.roles)`)).toEqual([3])
      expect(
        flagged(`export async function f(id: string) {\n  const profile = await getMyProfile()\n  return profile.roles\n}`),
      ).toEqual([3])
    })
    it('a typed parameter is not a bound name', () => {
      expect(flagged(`function f(target: Row) {\n  const me = await getMyProfile()\n  return target.roles\n}`)).toEqual([])
      expect(
        flagged(`function f(target: Row) {\n  const me = await getMyProfile()\n  return [me.roles]\n  target.roles\n}`),
      ).toEqual([3])
    })
    it('getMyProfileRead(): the failed-read flag, status and other fields', () => {
      expect(flagged(`const r = await getMyProfileRead()\nuse(r.readFailed, r.profile?.status, r.profile?.email)`)).toEqual([])
      expect(flagged(`const { profile, readFailed } = await getMyProfileRead()\nuse(profile?.status)`)).toEqual([])
      expect(flagged(`const active = activeRoles((await getMyProfileRead()).profile)`)).toEqual([])
      expect(flagged(`const { profile: fetched } = await getMyProfileRead()\nconst profile = fetched?.status === 'active' ? fetched : null\nconst roles = profile?.roles ?? []`)).toEqual([])
    })
    it('getMyProfileRead(): a field of the profile or of the read is not the profile (R4-F1)', () => {
      expect(flagged(`const r = await getMyProfileRead()\nconst s = r.profile?.status\nuse(s.roles, r.readFailed)`)).toEqual([])
      expect(flagged(`const r = await getMyProfileRead()\nuse(r.readFailed)\nconst f = r.readFailed\nf.roles`)).toEqual([])
      expect(flagged(`const r = await getMyProfileRead()\nconst { status } = r.profile!\nconst p = (await getMyProfileRead()).profile?.email\np.roles`)).toEqual([])
      expect(flagged(`const r = await getMyProfileRead()\nconst { roles } = other.profile!`)).toEqual([])
    })
    it('a two-step destructuring that does not name roles, or off another name', () => {
      expect(flagged(`const profile = await getMyProfile()\nconst { status } = profile!`)).toEqual([])
      expect(flagged(`const profile = await getMyProfile()\nconst { roles } = other ?? profile`)).toEqual([])
      expect(flagged(`const profile = await getMyProfile()\nconst { roles } = profile.extra`)).toEqual([])
    })
    it('a getMyProfileRead() marker with a reason', () => {
      expect(flagged(`const { profile } = await getMyProfileRead()\n// profile-roles-ok: stored roles are the point\nuse(profile?.roles)`)).toEqual([])
    })
    it('a member assignment is not a bound name', () => {
      expect(flagged(`const x = await getMyProfile()\nstate.profile = await getMyProfile()\nstate.roles`)).toEqual([])
    })
    it('a file that never calls getMyProfile', () => {
      expect(flagged(`const profile = await loadProfile()\nprofile.roles`)).toEqual([])
    })
    it('a marker with a reason, on the line or on a comment-only line above', () => {
      expect(flagged(`const p = await getMyProfile()\np.roles // profile-roles-ok: stored roles are the point`)).toEqual([])
      expect(flagged(`const p = await getMyProfile()\n// profile-roles-ok: stored roles are the point\np.roles`)).toEqual([])
    })
    it('comments that merely mention the shape', () => {
      expect(flagged(`const p = await getMyProfile()\n// p.roles was the old read`)).toEqual([])
    })
  })

  describe('fixtures: marker without a reason does not exempt', () => {
    it('bare marker', () => {
      expect(flagged(`const p = await getMyProfile()\np.roles // profile-roles-ok`)).toEqual([2])
      expect(flagged(`const p = await getMyProfile()\np.roles // profile-roles-ok:  `)).toEqual([2])
      expect(flagged(`const p = await getMyProfile()\nfoo() // profile-roles-ok: other\np.roles`)).toEqual([3])
    })
  })
  describe('rule 2 fixtures: a direct from(\'profiles\') select naming roles without status — flagged', () => {
    it('a single-line chain', () => {
      expect(flaggedSelects(`const { data } = await sb.from('profiles').select('roles').eq('id', id).single()`)).toEqual([1])
      expect(flaggedSelects(`const { data } = await (supabase as any).from("profiles").select("roles").eq('id', id).maybeSingle()`)).toEqual([1])
      expect(flaggedSelects(`supabase.from('profiles').select(\`roles\`).eq('id', id)`)).toEqual([1])
    })
    it('a multi-line chain: reported on the select line', () => {
      expect(flaggedSelects(`const { data } = await supabase\n  .from('profiles')\n  .select('roles')\n  .eq('id', user.id)\n  .maybeSingle<{ roles: string[] }>()`)).toEqual([3])
      expect(flaggedSelects(`const { data } = await supabase.from(\n  'profiles',\n)\n  .select(\n    'roles',\n  )`)).toEqual([4])
      expect(flaggedSelects(`const { data } = await supabase\n  .from('profiles')\n  .select(\`\n    id,\n    roles\n  \`)`)).toEqual([3])
    })
    it('extra columns, an alias, a cast', () => {
      expect(flaggedSelects(`sb.from('profiles').select('id, full_name, roles, admin_classifications')`)).toEqual([1])
      expect(flaggedSelects(`sb.from('profiles').select('id,roles')`)).toEqual([1])
      expect(flaggedSelects(`sb.from('profiles').select('r:roles')`)).toEqual([1])
      expect(flaggedSelects(`sb.from('profiles').select('id, roles::text')`)).toEqual([1])
    })
    it('a read inside Promise.all, a generic on the terminal, a typed select', () => {
      expect(flaggedSelects(`const [a, { data }] = await Promise.all([\n  f(),\n  supabase.from('profiles').select('roles').eq('id', id).single<{ roles: string[] }>(),\n])`)).toEqual([3])
      expect(flaggedSelects(`sb.from('profiles').select<'roles', { roles: string[] }>('roles')`)).toEqual([1])
    })
    it('a select string the detector cannot read', () => {
      expect(flaggedSelects(`sb.from('profiles').select(cols).eq('id', id)`)).toEqual([1])
      expect(flaggedSelects(`sb.from('profiles').select(\`id, \${extra}\`)`)).toEqual([1])
      expect(flaggedSelects(`sb.from('profiles').select('id, ' + 'roles')`)).toEqual([1])
      expect(flaggedSelects(`sb.from('profiles').select(COLUMNS)`)).toEqual([1])
    })
    it('a chain the scanner cannot follow to a select is flagged, never passed silently (R3-F2)', () => {
      // more than 300 characters of comments between from and select (comments are blanked to same-length spaces): followed, reported on the select line
      const longComment = `  // ${'x'.repeat(150)}\n  // ${'y'.repeat(150)}\n`
      expect(flaggedSelects(`sb\n  .from('profiles')\n${longComment}  .select('roles')`)).toEqual([5])
      // the from() is wrapped in a cast, so the next token is `)`, not `.select`
      expect(flaggedSelects(`const { data } = await (sb.from('profiles') as any).select('roles')`)).toEqual([1])
      // a builder held in a variable
      expect(flaggedSelects(`const q = sb.from('profiles')\nconst { data } = await q.select('roles')`)).toEqual([1])
    })
    it('two reads in one file are each reported', () => {
      expect(flaggedSelects(`a.from('profiles').select('roles')\nb.from('profiles').select('id, roles, status')\nc.from('profiles').select('roles').in('id', ids)`)).toEqual([1, 3])
    })
  })

  describe('rule 2 fixtures: not flagged', () => {
    it('status is selected', () => {
      expect(flaggedSelects(`sb.from('profiles').select('roles, status').eq('id', id).single()`)).toEqual([])
      expect(flaggedSelects(`sb.from('profiles').select('status, roles')`)).toEqual([])
      expect(flaggedSelects(`sb.from('profiles')\n  .select('id, full_name, roles, admin_classifications, status')`)).toEqual([])
      expect(flaggedSelects(`sb.from('profiles').select(\`\n  id,\n  roles,\n  status\n\`)`)).toEqual([])
    })
    it('roles is not selected', () => {
      expect(flaggedSelects(`sb.from('profiles').select('id, email, full_name')`)).toEqual([])
      expect(flaggedSelects(`sb.from('profiles').select('id, roles_label')`)).toEqual([])
      expect(flaggedSelects(`sb.from('profiles').select('id, employees(roles)')`)).toEqual([])
      expect(flaggedSelects(`sb.from('profiles').update({ x: 1 }).eq('id', id)`)).toEqual([])
    })
    it('select(\'*\') is out of scope (it carries status)', () => {
      expect(flaggedSelects(`sb.from('profiles').select('*').eq('id', id).single<Profile>()`)).toEqual([])
    })
    it('a chain filtered to active rows', () => {
      expect(flaggedSelects(`sb.from('profiles').select('id, roles').eq('status', 'active')`)).toEqual([])
      expect(flaggedSelects(`sb\n  .from('profiles')\n  .select('roles')\n  .eq("status", "active")\n  .in('id', ids)`)).toEqual([])
      // a different status filter proves nothing about the rows returned
      expect(flaggedSelects(`sb.from('profiles').select('id, roles').eq('status', 'pending')`)).toEqual([1])
    })
    it('another table, or a profiles embed', () => {
      expect(flaggedSelects(`sb.from('employees').select('roles')`)).toEqual([])
      expect(flaggedSelects(`sb.from('guard_requests').select('id, profiles(roles)')`)).toEqual([])
    })
    it('a comment that merely mentions the shape', () => {
      expect(flaggedSelects(`// sb.from('profiles').select('roles')\nconst x = 1`)).toEqual([])
    })
    it('a write-only chain is not a read, however long the comments before it', () => {
      expect(flaggedSelects(`sb.from('profiles').insert({ id })`)).toEqual([])
      expect(flaggedSelects(`sb.from('profiles').upsert({ id }, { onConflict: 'id' })`)).toEqual([])
      expect(flaggedSelects(`sb\n  .from('profiles')\n  // ${'x'.repeat(400)}\n  .delete()\n  .eq('id', id)`)).toEqual([])
      expect(flaggedSelects(`sb.from('profiles').update({ x: 1 }).eq('id', id)`)).toEqual([])
    })
    it('a marked chain the scanner cannot follow', () => {
      expect(flaggedSelects(`const { data } = await (sb.from('profiles') as any).select('roles') // profile-roles-ok: another user's row`)).toEqual([])
      expect(flaggedSelects(`// profile-roles-ok: another user's row\nconst q = sb.from('profiles')`)).toEqual([])
      expect(flaggedSelects(`const q = sb.from('profiles') // profile-roles-ok: builder only ever updated`)).toEqual([])
    })
    it('a marker with a reason: on the select line, the from line, or the comment-only line above either', () => {
      expect(flaggedSelects(`sb.from('profiles').select('roles') // profile-roles-ok: another user's row`)).toEqual([])
      expect(flaggedSelects(`// profile-roles-ok: another user's row\nsb.from('profiles').select('roles')`)).toEqual([])
      expect(flaggedSelects(`sb\n  // profile-roles-ok: another user's row\n  .from('profiles')\n  .select('roles')`)).toEqual([])
      expect(flaggedSelects(`sb\n  .from('profiles')\n  // profile-roles-ok: another user's row\n  .select('roles')`)).toEqual([])
      expect(flaggedSelects(`sb\n  .from('profiles') // profile-roles-ok: another user's row\n  .select('roles')`)).toEqual([])
      expect(flaggedSelects(`sb.from('profiles').select(cols) // profile-roles-ok: columns come from a constant`)).toEqual([])
    })
  })

  describe('rule 2 fixtures: a marker without a reason does not exempt', () => {
    it('bare marker, or one two lines away', () => {
      expect(flaggedSelects(`sb.from('profiles').select('roles') // profile-roles-ok`)).toEqual([1])
      expect(flaggedSelects(`sb.from('profiles').select('roles') // profile-roles-ok:  `)).toEqual([1])
      expect(flaggedSelects(`// profile-roles-ok: far away\nconst y = 2\nsb.from('profiles').select('roles')`)).toEqual([3])
    })
  })

})
