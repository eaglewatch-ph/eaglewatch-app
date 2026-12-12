// Static guard (issue #1940): the upload stack fails closed on an empty user id, so no caller may MAKE one up with `?? ''`.
// An uploader that quietly gets '' used to run with the account check off and write to `<folder>//...`; now it just
// refuses, so a fallback id turns a real sign-in problem into a dead upload field. Narrow the id (a required `string` prop,
// a redirect when signed out) or do not render the uploader without one.
// Scans app/, components/ and lib/ for: a `userId={... ?? ''}` JSX attribute in ANY file (a server
// page hands the id to an intermediate client component), a `userId: ... ?? ''` property and a literal `userId=""` in a file that mounts <EagerUploader>, and the call
// arguments of useEagerUploads / uploadPhotoDirect / uploadPhotosDirect / uploadWithProgress / fetchServerToken.
// Also (same files): a `userId = ''` destructuring default / declaration and `const [userId, setUserId] = useState('')`.
// `draftKey(..., userId ?? '', ...)` storage keys are deliberately NOT covered.
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '../..')
const SCAN_DIRS = ['app', 'components', 'lib']
const SKIP_DIRS = new Set(['node_modules', '.next', '__tests__', '.worktrees', 'dist', 'coverage'])
const TEST_FILE = /\.(test|spec)\.(ts|tsx)$/
const EMPTY_FALLBACK = /(\?\?|\|\|)\s*(''|""|``)/
// Files that mount an uploader, or hand the id to one (ScreeningCriteria / DisciplineEndorsementTab / ThirdDayUpdateModal wrap EagerUploader).
const UPLOADER_FILE = /\b(EagerUploader|ScreeningCriteria|DisciplineEndorsementTab|ThirdDayUpdateModal)\b/
const CALLS = ['useEagerUploads', 'uploadPhotoDirect', 'uploadPhotosDirect', 'uploadWithProgress', 'fetchServerToken']

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' ')).replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length))
}

/** The text between the parentheses of a call that starts at `open` (the index of its `(`). */
function callArgs(src: string, open: number): string {
  let depth = 0
  let quote: string | null = null
  for (let i = open; i < src.length; i++) {
    const c = src[i]
    if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue }
    if (c === '"' || c === "'" || c === '`') quote = c
    else if (c === '(') depth++
    else if (c === ')' && --depth === 0) return src.slice(open + 1, i)
  }
  return src.slice(open + 1)
}

/** Descriptions of every empty-string id fallback in `source` (comments are ignored). */
export function emptyUserIdFallbacks(source: string): string[] {
  const src = stripComments(source)
  const hits: string[] = []
  // Every scanned file (a server page hands the id to an intermediate client component and names no uploader):
  // an id FALLBACK as a JSX attribute value, userId={x ?? ''} / userId={''}. (The `userId: x ?? ''` property form stays
  // file-scoped: unrelated code such as the manpower-deviation PDF route and the anomaly rules uses it for audit labels.)
  for (const m of src.matchAll(/\buserId=\{([^{}]*)\}/g)) {
    if (/^\s*(''|""|``)\s*$/.test(m[1]) || EMPTY_FALLBACK.test(m[1])) hits.push(m[0])
  }
  if (UPLOADER_FILE.test(src)) {
    // Object property: userId: x ?? ''
    for (const m of src.matchAll(/\buserId:\s*[^,}\n]*?(?:\?\?|\|\|)\s*(?:''|"")/g)) hits.push(m[0])
    // Destructuring default, parameter default or declaration: { userId = '' } / let userId = ''.
    for (const m of src.matchAll(/(?:[{,(]\s*|\b(?:const|let|var)\s+)userId\s*=\s*(?:''|""|``)/g)) hits.push(m[0])
    // Empty initial state: const [userId, setUserId] = useState('') (a type argument is allowed).
    for (const m of src.matchAll(/\[\s*userId\s*,\s*setUserId\s*\]\s*=\s*useState(?:<[^>()]*>)?\(\s*(?:''|""|``)\s*\)/g)) hits.push(m[0])
    // The literal userId="" attribute stays file-scoped: ShiftTimesEditor passes it to a non-upload component on purpose.
    for (const m of src.matchAll(/\buserId=""/g)) hits.push(m[0])
  }
  for (const name of CALLS) {
    for (const m of src.matchAll(new RegExp(`\\b${name}\\s*\\(`, 'g'))) {
      const args = callArgs(src, m.index! + m[0].length - 1)
      if (EMPTY_FALLBACK.test(args)) hits.push(`${name}(${args.replace(/\s+/g, ' ').slice(0, 80)}`)
    }
  }
  return hits
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), out) }
    else if (/\.(ts|tsx)$/.test(e.name) && !TEST_FILE.test(e.name)) out.push(path.join(dir, e.name))
  }
  return out
}

describe('emptyUserIdFallbacks scanner', () => {
  it('flags an EagerUploader userId fallback and an upload-call fallback', () => {
    expect(emptyUserIdFallbacks(`<EagerUploader name="a" userId={userId ?? ''} />`)).toEqual([`userId={userId ?? ''}`])
    expect(emptyUserIdFallbacks(`<EagerUploader userId="" />`)).toEqual([`userId=""`])
    expect(emptyUserIdFallbacks(`useEagerUploads({ bucket, folder, userId: u ?? '' })`)).toHaveLength(1)
    expect(emptyUserIdFallbacks(`<ScreeningCriteria config={{ userId: userId ?? '', a: 1 }} />`)).toHaveLength(1)
    expect(emptyUserIdFallbacks(`await uploadPhotoDirect(file, user?.id ?? '', 'uir')`)).toHaveLength(1)
  })
  it('flags an id fallback in a file that names none of the uploader components (server page)', () => {
    expect(emptyUserIdFallbacks(`return <GuardMovementClient userId={user?.id ?? ''} rows={rows} />`)).toEqual([`userId={user?.id ?? ''}`])
    expect(emptyUserIdFallbacks(`<DisciplineCasesClient userId={access?.userId || ""} />`)).toHaveLength(1)
    expect(emptyUserIdFallbacks(`<Client userId={''} />`)).toEqual([`userId={''}`])
    expect(emptyUserIdFallbacks(`const props = { userId: user?.id ?? '' }`)).toEqual([]) // property form is file-scoped (unrelated audit labels use it)
  })
  it('flags an empty userId destructuring default, declaration and useState initial value', () => {
    expect(emptyUserIdFallbacks(`<EagerUploader userId={userId} />\nfunction Form({ userId = '' }: P) {}`)).toEqual([`{ userId = ''`])
    expect(emptyUserIdFallbacks(`<EagerUploader userId={userId} />\nconst userId = ""`)).toEqual([`const userId = ""`])
    expect(emptyUserIdFallbacks(`<EagerUploader userId={userId} />\nlet userId = ''`)).toEqual([`let userId = ''`])
    expect(emptyUserIdFallbacks(`<EagerUploader userId={userId} />\nconst [userId, setUserId] = useState('')`)).toEqual([`[userId, setUserId] = useState('')`])
    expect(emptyUserIdFallbacks(`<EagerUploader userId={userId} />\nconst [userId, setUserId] = useState<string>("")`)).toHaveLength(1)
  })
  it('allows narrowed ids, draft keys, comments and other components', () => {
    expect(emptyUserIdFallbacks(`<EagerUploader userId={userId} />`)).toEqual([])
    expect(emptyUserIdFallbacks(`<EagerUploader userId={p.userId} /> draftKey('x', userId ?? '', g)`)).toEqual([])
    expect(emptyUserIdFallbacks(`// useEagerUploads({ userId: u ?? '' })\n<EagerUploader userId={u} />`)).toEqual([])
    expect(emptyUserIdFallbacks(`<EditShiftTimesModal userId="" />`)).toEqual([])
    expect(emptyUserIdFallbacks(`<ShiftTimesEditor userId="" detachmentId={id} />`)).toEqual([]) // literal userId="" is file-scoped (ShiftTimesEditor)
    expect(emptyUserIdFallbacks(`<Client userId={user.id} other={a ?? ''} />`)).toEqual([])
    expect(emptyUserIdFallbacks(`function Form({ userId = '' }) {}\nconst [userId, setUserId] = useState('')`)).toEqual([]) // no uploader in the file
    expect(emptyUserIdFallbacks(`<EagerUploader userId={userId} />\nconst [userId, setUserId] = useState<string | undefined>(undefined)`)).toEqual([])
  })
})

describe('upload user ids are never defaulted to an empty string', () => {
  it('no EagerUploader / upload-stack caller uses `?? \'\'` for the user id', () => {
    const offenders: string[] = []
    for (const d of SCAN_DIRS) {
      for (const f of walk(path.join(ROOT, d))) {
        const hits = emptyUserIdFallbacks(fs.readFileSync(f, 'utf8'))
        for (const h of hits) offenders.push(`${path.relative(ROOT, f)}: ${h}`)
      }
    }
    expect(offenders).toEqual([])
  })
})
