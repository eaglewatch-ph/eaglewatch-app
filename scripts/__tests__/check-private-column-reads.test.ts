// Unit tests for scripts/check-private-column-reads.mjs, the guard behind `npm run lint:private-columns`: a login's client
// may name only the open columns of `profiles`, `mcdo_stores`, `detachments` and `clients`; anything else is refused with
// 42501 at runtime.
// Each row plants one shape and is named by what would slip through without it.
import { describe, it, expect } from 'vitest'
import { TABLES, scanSources } from '../check-private-column-reads.mjs'

const IMPORTS = `import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
`
/** A function body where `sb` is a login's client and `admin` the service-role one. */
const body = (code: string) => `${IMPORTS}export async function f(x: string, asc: boolean) {
  const sb = await createClient()
  const admin = createAdminClient()
  ${code}
}`
/** A function handed its client. */
const given = (code: string) => `export async function f(db: any, x: string) {\n${code}\n}`

type Sources = string | Record<string, string>
const scan = (sources: Sources) => scanSources(typeof sources === 'string' ? { 'app/a.ts': sources } : sources)
/** `reason table col,col` per violation, sorted. */
const found = (sources: Sources) => scan(sources).violations.map((v) => `${v.reason} ${v.table} ${[...v.columns].sort().join(',')}`.trim()).sort()

const P = (cols: string) => [`login-client profiles ${cols}`.trim()]
const M = (cols: string) => [`login-client mcdo_stores ${cols}`.trim()]
const D = (cols: string) => [`login-client detachments ${cols}`.trim()]
const C = (cols: string) => [`login-client clients ${cols}`.trim()]
const OPEN_MARKER = '// pii-read: open-columns — the search names open columns only'

const REFUSED: Array<[string, Sources, string[]]> = [
  // select texts
  ['a closed column in select()', body(`await sb.from('profiles').select('id, email')`), P('email')],
  ['an alias, a cast or a json path hiding the column', body(`await sb.from('profiles').select('a:email, created_at::date, office_staff_claim->>k')`), P('created_at,email,office_staff_claim')],
  ['select(*)', body(`await sb.from('profiles').select('*', { count: 'exact', head: true })`), P('*')],
  ['an empty select()', body(`await sb.from('mcdo_stores').select()`), M('*')],
  ['the select() after an insert', body(`await sb.from('profiles').insert({ id: x }).select()`), P('*')],
  ['the select() after an update', body(`await sb.from('profiles').update({ status: x }).eq('id', x).select('email')`), P('email')],
  ['the select() after an upsert', body(`await sb.from('mcdo_stores').upsert({ id: x }).select('om_email')`), M('om_email')],
  ['the select() after a delete', body(`await sb.from('mcdo_stores').delete().eq('id', x).select()`), M('*')],
  ['a column nobody has decided about yet', body(`await sb.from('profiles').select('id, brand_new_column')`), P('brand_new_column')],
  // embeds in another table's select
  ['an embed', body(`await sb.from('t').select('id, profiles(full_name, email)')`), P('email')],
  ['an aliased embed with a hint and !inner', body(`await sb.from('t').select('owner:profiles!assigned_to!inner(email)')`), P('email')],
  ['a nested embed', body(`await sb.from('t').select('a(b(profiles(contact_number)))')`), P('contact_number')],
  ['a spread embed', body(`await sb.from('t').select('id, ...profiles!created_by(email)')`), P('email')],
  ['an embed by the foreign-key column name', body(`await sb.from('t').select('issuer:issued_by(email)')`), P('email')],
  ['a star inside an embed', body(`await sb.from('t').select('id, mcdo_stores!mcdo_store_id(*)')`), M('*')],
  // filters and ordering
  ...(['eq', 'neq', 'ilike', 'in', 'is', 'order'] as const).map(
    (m): [string, Sources, string[]] => [`.${m}() on a closed column`, body(`await sb.from('profiles').select('id').${m}('email', x)`), P('email')]),
  ['.not() and .filter()', body(`await sb.from('profiles').select('id').not('email', 'is', null).filter('last_seen_at', 'gt', x)`), P('email,last_seen_at')],
  ['.match()', body(`await sb.from('profiles').select('id').match({ status: 'a', email: x })`), P('email')],
  ['.or(), also inside and()', body('await sb.from(\'profiles\').select(\'id\').or(`full_name.ilike.%${x}%,and(status.eq.a,email.ilike.%${x}%)`)'), P('email')],
  ['.or() assembled from a list', body('await sb.from(\'profiles\').select(\'id\').or([\'full_name\', \'email\'].map((c) => `${c}.ilike.${x}`).join(\',\'))'), P('email')],
  ['a filter on a write with no select', body(`await sb.from('profiles').update({ status: x }).eq('email', x)`), P('email')],
  ['a dotted filter on an aliased embed', body(`await sb.from('t').select('owner:profiles!inner(id)').eq('owner.email', x)`), P('email')],
  ['ordering by an embed, as embed(col)', body(`await sb.from('t').select('id, profiles(id)').order('profiles(email)')`), P('email')],
  ['referencedTable on order() and or()', body(`await sb.from('t').select('id, profiles(id)').order('created_at', { referencedTable: 'profiles' }).or('email.eq.a', { referencedTable: 'profiles' })`), P('created_at,email')],
  ['filter options kept in a name that is given a new value', body(`let opts: { referencedTable?: string } = { referencedTable: 'other' }\n opts = {}\n await sb.from('profiles').select('id').or('email.eq.a', opts)`), P('email')],
  ['a referencedTable picked at runtime', body(`await sb.from('profiles').select('id, t(id)').or('email.eq.a', { referencedTable: asc ? 't' : 'profiles' })`), P('email')],
  ['a referencedTable kept in a name that can become undefined', body(`let target: string | undefined = 'other'\n target = undefined\n await sb.from('profiles').select('id').or('email.eq.a', { referencedTable: target })`), P('email')],
  ['a select text whose property a later spread replaces', body(`const over = { cols: 'id, email' }\n const cfg = { cols: 'id', ...over }\n await sb.from('profiles').select(cfg.cols)`), P('')],
  ['a select text whose property is written twice', body(`const cfg = { cols: 'id', 'cols': 'id, email' }\n await sb.from('profiles').select(cfg.cols)`), P('email')],
  ['an ordering column chosen at runtime among closed ones', body(`await sb.from('profiles').select('id').order(asc ? 'full_name' : 'email')`), P('email')],
  // what cannot be resolved is refused, not skipped
  ['a select text only known at runtime', body(`await sb.from('profiles').select(x)`), P('')],
  ['a filter column only known at runtime', body(`await sb.from('profiles').select('id').order(x)`), P('')],
  ['an .or() text only known at runtime', body(`await sb.from('profiles').select('id').or(x)`), P('')],
  ['a select text extended with +=', body(`let cols = 'id'\n if (asc) cols += ', email'\n await sb.from('profiles').select(cols)`), P('')],
  ['a filter list filled with push()', body(`const parts = ['id.eq.a']\n parts.push(x)\n await sb.from('profiles').select('id').or(parts.join(','))`), P('')],
  ['a column list reassigned as a whole', body(`let cols = ['id']\n if (asc) cols = ['id', 'email']\n await sb.from('profiles').select(cols.join(','))`), P('')],
  ['a table name kept as data', body(`const cfg = [{ table: 'profiles' }]\n await sb.from(cfg[0].table).select('email')`), ['unclear-table profiles']],
  // builders split over statements and functions
  ['a filter added in a later statement', body(`let q = sb.from('profiles').select('id')\n if (asc) q = q.eq('email', x)\n await q`), P('email')],
  ['an ordering added to a stored from()', body(`const t = sb.from('profiles')\n const q = t.select('id')\n await q.order('created_at')`), P('created_at')],
  ['a filter added by a function the query is passed to', body(`const narrow = (q: any) => q.eq('email', x)\n await narrow(sb.from('profiles').select('id'))`), P('email')],
  ['a filter added after a local builder function returns', body(`const base = () => sb.from('profiles').select('id')\n await base().eq('email', x)`), P('email')],
  ['a paging tiebreak that orders by a closed column', body(`await fetchAllRows(() => sb.from('profiles').select('id'), { tiebreak: 'email' })`), P('email')],
  ['a query handed to a function the guard cannot read', body(`await elsewhere(sb.from('profiles').select('id'))`), P('')],
  // constants and helpers across modules
  ['an embed constant imported from another module', {
    'lib/e.ts': `export const WHO = 'who:profiles!by(email)'`,
    'app/a.ts': body('await sb.from(\'t\').select(`*, ${WHO}`)').replace(IMPORTS, `${IMPORTS}import { WHO } from '@/lib/e'\n`),
  }, P('email')],
  ['a select constant imported through a re-export', {
    'lib/c.ts': `export const COLS = 'id, email'`,
    'lib/index.ts': `export { COLS } from './c'`,
    'app/a.ts': body(`await sb.from('profiles').select(COLS)`).replace(IMPORTS, `${IMPORTS}import { COLS } from '../lib'\n`),
  }, P('email')],
  ['a table name passed into a helper', body(`const read = (db: any, table: string, cols: string) => db.from(table).select(cols)\n await read(sb, 'profiles', 'id, email')`), P('email')],
  ['an embed constant handed to a helper the guard cannot read', body(`const COLS = 'id, profiles(email)'\n await elsewhere(sb, COLS)`), ['loose-embed profiles email']],
  // which client
  ['a client chosen by a ternary', body(`const c = asc ? admin : sb\n await c.from('profiles').select('email')`), P('email')],
  ['a client reassigned in a branch', body(`let c: any = createAdminClient()\n if (asc) c = sb\n await c.from('profiles').select('email')`), P('email')],
  ['a service client that a later spread can replace', body(`const over = { db: sb }\n const c = { db: createAdminClient(), ...over }\n await c.db.from('profiles').select('email')`), ['no-marker profiles email']],
  ['a login client with a service-role marker on it', body(`// pii-read: service-role — requireAdmin()\n await sb.from('profiles').select('email')`), P('email')],
  ['a login client returned by an imported gate', {
    'lib/gate.ts': `${IMPORTS}export async function gate() {\n const supabase = await createClient()\n return { supabase }\n}`,
    'app/a.ts': `import { gate } from '@/lib/gate'\nexport async function f() {\n const { supabase } = await gate()\n await supabase.from('profiles').select('email')\n}`,
  }, P('email')],
  ['a service-role key that falls back to the anon key', `import { createClient } from '@supabase/supabase-js'\nconst sb = createClient('u', process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!)\nsb.from('profiles').select('email')`, P('email')],
  ['a key looked up by a computed name', `import { createClient } from '@supabase/supabase-js'\nconst other = 'NEXT_PUBLIC_SUPABASE_ANON_KEY'\nconst sb = createClient('u', process.env[on ? 'SUPABASE_SERVICE_ROLE_KEY' : other]!)\nsb.from('profiles').select('email')`, ['no-marker profiles email']],
  ['the browser client', `import { createClient } from '@/lib/supabase/client'\nconst sb = createClient()\nsb.from('profiles').select('email')`, P('email')],
  ['a client passed in, with no marker', given(`await db.from('profiles').select('email')`), ['no-marker profiles email']],
  ['a service client built in another file, with no marker', {
    'lib/db.ts': `${IMPORTS}export const db = () => createAdminClient()`,
    'app/a.ts': `import { db } from '@/lib/db'\nexport const f = () => db().from('profiles').select('email')`,
  }, ['no-marker profiles email']],
  ['a marker two lines above', given(`// pii-read: service-role — gate\n\n await db.from('profiles').select('email')`), ['no-marker profiles email']],
  ['marker text inside a template', given('const s = `\n// pii-read: service-role — gate`; await db.from(\'profiles\').select(\'email\')'), ['no-marker profiles email']],
  ['a marker naming no gate', given(`// pii-read: service-role\n await db.from('profiles').select('email')`), ['no-gate profiles email']],
  ['a marker on a read of open columns only', given(`// pii-read: service-role — gate\n await db.from('profiles').select('full_name')`), ['needless-marker profiles']],
  ['a marker where the client is already seen to be service-role', body(`// pii-read: service-role — gate\n await admin.from('profiles').select('email')`), ['needless-marker profiles']],
  // sites and companies
  ['a site contact column', body(`await sb.from('detachments').select('id, contact_number')`), D('contact_number')],
  ['a company recipient list', body(`await sb.from('clients').select('id, client_email_bcc')`), C('client_email_bcc')],
  ['a whole site row', body(`await sb.from('detachments').select('*').eq('id', x)`), D('*')],
  ['a site embed by a foreign-key column name', body(`await sb.from('t').select('store:store_id(name, email)')`), D('email')],
  ['a company embed inside a site embed', body(`await sb.from('t').select('detachments(name, clients(dmc_portal_email))')`), C('dmc_portal_email')],
  // the open-columns marker
  ['an open-columns marker on a read that names a closed column', body(`${OPEN_MARKER}\n await sb.from('detachments').select('id, contact_name').or(x)`), D('contact_name')],
  ['an open-columns marker standing in for the service-role one', given(`${OPEN_MARKER}\n await db.from('detachments').select('email')`), ['no-marker detachments email']],
  ['an open-columns marker with no reason', body(`// pii-read: open-columns\n await sb.from('detachments').select('id').or(x)`), ['no-gate detachments']],
  ['an open-columns marker where nothing is unreadable', body(`${OPEN_MARKER}\n await sb.from('detachments').select('id')`), ['needless-marker detachments']],
  ['an open-columns marker on a service-role client', body(`${OPEN_MARKER}\n await admin.from('detachments').select('id').or(x)`), ['needless-marker detachments']],
  ['a service-role marker on runtime text a login reads', body(`// pii-read: service-role — gate\n await sb.from('detachments').select('id').or(x)`), D('')],
]

const ALLOWED: Array<[string, Sources]> = [
  ['every open profiles column, filtered and ordered', body(`await sb.from('profiles').select('${TABLES.profiles.open.join(', ')}').eq('status', x).order('full_name')`)],
  ['every open mcdo_stores column', body(`await sb.from('mcdo_stores').select('${TABLES.mcdo_stores.open.join(', ')}')`)],
  ['open columns through embeds, a count aggregate and an embed null filter', body(`await sb.from('t').select('id, profiles(full_name, count), mcdo_stores!mcdo_store_id(store_name)').not('profiles', 'is', null).eq('profiles.status', x)`)],
  ['an open .or() with runtime values', body('await sb.from(\'profiles\').select(\'id\').or(`full_name.ilike.%${x}%,id.in.(${x})`)')],
  ['a write that reads nothing back', body(`await sb.from('profiles').update({ email: x }).eq('id', x)`)],
  ['the same column name on another table', body(`await sb.from('employees').select('email, contact_number').eq('email', x)`)],
  ['the service-role client built here', body(`await admin.from('profiles').select('*')`)],
  ['a cast service-role client', body(`await (admin as any).from('profiles').select('email')`)],
  ['a small local client helper', body(`const db = () => createAdminClient() as any\n await db().from('profiles').select('email')`)],
  ['a service-role client or nothing', body(`const c = asc ? createAdminClient() : null\n await c?.from('profiles').select('email')`)],
  ['a service-role client out of Promise.all', body(`const [a] = await Promise.all([createAdminClient()])\n await a.from('profiles').select('email')`)],
  ['a service-role client written after a spread', body(`const over = { db: sb }\n const c = { ...over, db: createAdminClient() }\n await c.db.from('profiles').select('email')`)],
  ['a marked read through a client passed in', given(`// pii-read: service-role — requireAdmin() in the page\n await db.from('profiles').select('email')`)],
  ['a marked multi-line read', given(`const { data } = await db\n // pii-read: service-role — requireAdmin() in the page\n .from('profiles')\n .select('email')`)],
  ['the employees guard marker on an employees read that embeds open profile columns', given(`// pii-read: service-role — requireAdmin()\n await db.from('employees').select('sss_number, profiles(full_name)')`)],
  ['Array.from and a storage bucket', body(`Array.from(x); await sb.storage.from('profiles').list()`)],
  ['every open site and company column', body(`await sb.from('detachments').select('${TABLES.detachments.open.join(', ')}')\n await sb.from('clients').select('${TABLES.clients.open.join(', ')}')`)],
  ['a runtime filter a person vouches for', body(`${OPEN_MARKER}\n await sb.from('detachments').select('id').or(x)`)],
  ['a runtime filter on a handed client that a person vouches for', given(`${OPEN_MARKER}\n await db.from('detachments').select('id').or(x)`)],
  ['a table name kept as data that a person vouches for', body(`const cfg = [\n ${OPEN_MARKER}\n { table: 'detachments' }]\n await sb.from(cfg[0].table).select('id')`)],
]

describe('check-private-column-reads', () => {
  it.each(REFUSED)('refuses %s', (_name, sources, expected) => {
    expect(found(sources)).toEqual(expected)
  })

  it.each(ALLOWED)('allows %s', (_name, sources) => {
    expect(found(sources)).toEqual([])
  })

  it('counts the reads it looked at, so a scan that sees nothing is visible', () => {
    expect(scan(body(`await sb.from('profiles').select('id')\n await sb.from('t').select('profiles(id)')\n await sb.from('t').select('id')`)).reads).toBe(2)
    expect(scan(body(`await sb.from('t').select('id')`)).reads).toBe(0)
  })

  it('reports the line a reader has to change', () => {
    const { violations } = scan(body(`const { data } = await sb\n .from('profiles')\n .select('email')`))
    expect(violations.map((v) => [v.file, v.line])).toEqual([['app/a.ts', 7]])
  })
})
