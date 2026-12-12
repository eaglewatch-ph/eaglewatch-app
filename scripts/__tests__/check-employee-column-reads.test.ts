import { describe, it, expect } from 'vitest'
// Plain .mjs guard imported straight from the test, as the sibling guards'
// tests do (e.g. check-wide-scope-filters.test.ts).
import { scanSource } from '../check-employee-column-reads.mjs'

type Violation = { file: string; line: number; column: string | null; reason: string }

const scan = (src: string, file = 'a.ts'): Violation[] => scanSource(file, src) as Violation[]
const cols = (src: string) => scan(src).map((v) => v.column)

describe('check-employee-column-reads', () => {
  it.each(['employees!employee_id!inner', 'person:employees!employee_id!left'])('checks protected columns in %s embeds', (relation) => {
    const src = `await supabase.from('detachment_supervisors').select('${relation}(id, contact_number)')`
    expect(cols(src)).toEqual(['contact_number'])
    expect(scan(src.replace('id, contact_number', 'id, full_name'))).toEqual([])
  })

  it('accepts a select of allowed columns', () => {
    const src = `const { data } = await supabase.from('employees').select('id, full_name')`
    expect(scan(src).length).toBe(0)
  })

  it('flags a disallowed column in select()', () => {
    const src = `const { data } = await supabase.from('employees').select('id, sss_number')`
    const v = scan(src)
    expect(v.length).toBe(1)
    expect(v[0].column).toBe('sss_number')
    expect(v[0].reason).toBe('not-granted')
  })

  it('flags a disallowed column used only in a filter', () => {
    const src = `await supabase.from('employees').select('id').eq('atm_number', x)`
    expect(cols(src)).toEqual(['atm_number'])
  })

  it('flags a disallowed column used only in .or()', () => {
    const src = `await supabase.from('employees').select('id').or('bir_tin.eq.1,full_name.eq.x')`
    expect(cols(src)).toEqual(['bir_tin'])
  })

  it('flags a disallowed column used only in .order()', () => {
    // A CLOSED column, not merely a sensitive-sounding one: birth_date used to
    // stand here and stopped being a violation the moment the grant landed with
    // the deferred tier open. sss_number is in the 44 the grant actually closes.
    const src = `await supabase.from('employees').select('id').order('sss_number')`
    expect(cols(src)).toEqual(['sss_number'])
  })

  it('flags select(*)', () => {
    const src = `await supabase.from('employees').select('*')`
    expect(scan(src)[0].reason).toBe('select-star')
  })

  it('flags select(*) that carries an embed', () => {
    const src = `await supabase.from('employees').select('*, detachments!detachment_id(name)')`
    expect(scan(src)[0].reason).toBe('select-star')
  })

  it('flags a PostgREST embed of employees with a disallowed column', () => {
    const src = `await supabase.from('dar_entries').select('id, employees!guard_id(full_name, hdmf_id)')`
    expect(cols(src)).toEqual(['hdmf_id'])
  })

  it('flags a template-literal select it cannot parse statically', () => {
    const src = 'await supabase.from(\'employees\').select(`id, ${cols}`)'
    expect(scan(src)[0].reason).toBe('unparseable-select')
  })

  it('honours an explicit service-role escape hatch', () => {
    const src = [
      '// pii-read: service-role — admin-gated, see requireAdmin() above',
      `await admin.from('employees').select('*')`,
    ].join('\n')
    expect(scan(src).length).toBe(0)
  })

  it('does NOT honour the escape hatch two lines up', () => {
    const src = [
      '// pii-read: service-role',
      '',
      `await admin.from('employees').select('*')`,
    ].join('\n')
    expect(scan(src).length).toBe(1)
  })

  // 🚨 A fifth fail-open of the family recorded in the eaglewatch-static-guards
  // skill, and this one SHIPPED: two AWOL selects carried the marker INSIDE a
  // multi-line `.select(\`…\`)` template. JS does not treat `//` as a comment
  // there, so postgrest-js sent the marker text as part of the column list and
  // PostgREST answered PGRST100 — the AWOL due-list and every letter PDF
  // silently returned nothing, while the guard reported both files clean.
  // The marker must be a REAL comment, not marker-shaped text inside a string.
  it('does NOT honour a marker that is inside a template literal', () => {
    const src = [
      `await admin.from('awol_cases').select(\``,
      '  id,',
      '  // pii-read: service-role — looks like a comment, is not one',
      '  employees ( id, contact_number )',
      '`)',
    ].join('\n')
    expect(cols(src)).toEqual(['contact_number'])
  })

  it('does NOT honour a marker that is inside a quoted string', () => {
    const src = [
      `const note = 'x'`,
      `const banner = '// pii-read: service-role'`,
      `await admin.from('employees').select('sss_number')`,
    ].join('\n')
    expect(cols(src)).toEqual(['sss_number'])
  })

  // The polarity control for the two above: the SAME embed, with the marker
  // moved out of the template to a real comment line, must be silent again.
  it('honours the marker when the embed leads the template', () => {
    const src = [
      '// pii-read: service-role — admin-gated, see requireAdmin() above',
      `await admin.from('awol_cases').select(\`employees ( id, contact_number ),`,
      '  id',
      '`)',
    ].join('\n')
    expect(scan(src).length).toBe(0)
  })
})

// `.select()` with no argument is not a narrow read: supabase-js sends
// `select=*`. It 42501s under a partial grant exactly like an explicit star, so
// it must not be waved through as "unparseable".
describe('check-employee-column-reads — argumentless select', () => {
  it('treats select() with no argument as a star read', () => {
    const src = `await supabase.from('employees').select()`
    const v = scanSource('a.ts', src) as Violation[]
    expect(v.length).toBe(1)
    expect(v[0].reason).toBe('select-star')
  })
})

// 13 real read sites pass a named constant rather than an inline string. If the
// guard cannot resolve those, they come back `unparseable-select` and the audit
// has a 13-site hole — while telling each one to "hoist it to a module
// constant", which is what it had already done.
describe('check-employee-column-reads — same-file constants', () => {
  it('resolves a const select list and flags a closed column in it', () => {
    const src = [
      `const EMP_COLS = 'id, full_name, sss_number'`,
      `await supabase.from('employees').select(EMP_COLS)`,
    ].join('\n')
    expect(scan(src).map((v) => v.column)).toEqual(['sss_number'])
  })

  it('resolves a const built by concatenation', () => {
    const src = [
      `const COLS =`,
      `  'id, full_name, ' +`,
      `  'atm_number'`,
      `await supabase.from('employees').select(COLS)`,
    ].join('\n')
    expect(scan(src).map((v) => v.column)).toEqual(['atm_number'])
  })

  it('resolves a template literal whose interpolation is a known constant', () => {
    const src = [
      `const EMP_COLS = 'id, full_name'`,
      'await supabase.from(\'employees\').select(`${EMP_COLS}, bir_tin`)',
    ].join('\n')
    expect(scan(src).map((v) => v.column)).toEqual(['bir_tin'])
  })

  it('accepts a resolved const naming only allowed columns', () => {
    const src = [
      `const EMP_COLS = 'id, full_name, guard_code'`,
      `await supabase.from('employees').select(EMP_COLS)`,
    ].join('\n')
    expect(scan(src).length).toBe(0)
  })

  // The polarity that matters most: a value the guard CANNOT prove must stay
  // reported, not be quietly resolved to something convenient.
  it('still reports unparseable when the value depends on a parameter', () => {
    const src = [
      `export async function load(field: string) {`,
      '  await supabase.from(\'employees\').select(`id, ${field}, full_name`)',
      `}`,
    ].join('\n')
    expect(scan(src)[0].reason).toBe('unparseable-select')
  })

  it('still reports unparseable for a select whose first arg is a bare parameter', () => {
    const src = [
      `export async function load(col: string) {`,
      `  await supabase.from('employees').select(col, { count: 'exact' })`,
      `}`,
    ].join('\n')
    expect(scan(src)[0].reason).toBe('unparseable-select')
  })
})

// ---------------------------------------------------------------------------
// Arguments the guard once resolved only HALFWAY, or skipped outright.
//
// Every row here reds if its fix is reverted, and each was verified to produce
// ZERO findings before the fix — the failure mode was silence, not a wrong
// column, so a test that merely asserts "some violation" would have passed
// against the broken guard too. Add a ROW, never a one-off test.
// ---------------------------------------------------------------------------
describe('check-employee-column-reads — runtime-built arguments', () => {
  // An INLINE concatenation. `firstStringArg` used to win the race against
  // `readConcat` and return only the opening literal, dropping the rest of the
  // chain in silence. This is the shape the repo's own long selects use.
  it('reads past the first segment of an inline concatenated select', () => {
    const src = `await supabase.from('employees').select('id, full_name, ' + 'sss_number, atm_number')`
    expect(cols(src).sort()).toEqual(['atm_number', 'sss_number'])
  })

  it('still accepts an inline concatenation naming only allowed columns', () => {
    const src = `await supabase.from('employees').select('id, ' + 'full_name, guard_code')`
    expect(scan(src).length).toBe(0)
  })

  // A logic tree written as a template literal — the ordinary spelling in this
  // repo. The columns are static even though the VALUES interpolate, so they
  // must still be read; the old code returned null and `continue`d.
  it('reads the columns of a template-literal .or() whose values interpolate', () => {
    const src = 'await supabase.from(\'employees\').select(\'id\').or(`bir_tin.ilike.%${q}%,full_name.ilike.%${q}%`)'
    expect(cols(src)).toEqual(['bir_tin'])
  })

  it('leaves a template-literal .or() over allowed columns clean', () => {
    const src = 'await supabase.from(\'employees\').select(\'id\').or(`full_name.ilike.%${q}%,guard_code.ilike.%${q}%`)'
    expect(scan(src).length).toBe(0)
  })

  // A value LIST is parenthesised and interpolated — two of these are live in
  // the repo. They must NOT read as an interpolated column.
  it('does not mistake an interpolated id-list value for a runtime column', () => {
    const src = 'await supabase.from(\'employees\').select(\'id\').or(`user_id.in.(${ids.join(\',\')}),linked_user_ids.ov.{${ids.join(\',\')}}`)'
    expect(scan(src).length).toBe(0)
  })

  // …but a clause whose COLUMN side interpolates genuinely is unknowable.
  it('reports a logic tree that builds its column name at runtime', () => {
    const src = 'await supabase.from(\'employees\').select(\'id\').or(`${col}.eq.1,id.eq.2`)'
    expect(scan(src)[0].reason).toBe('unparseable-filter')
  })

  // A filter column supplied as a template or a variable was skipped entirely.
  it('reads a closed column named by a single-part template filter', () => {
    const src = 'await supabase.from(\'employees\').select(\'id\').eq(`sss_number`, v)'
    expect(cols(src)).toEqual(['sss_number'])
  })

  it('reports a filter whose column is a bare variable', () => {
    const src = `await supabase.from('employees').select('id').eq(sortCol, v)`
    expect(scan(src)[0].reason).toBe('unparseable-filter')
  })

  // The aggregate strip sat BELOW the embed check, so both were parens and the
  // strip was unreachable: an aggregate over a closed column read as an embed.
  it('flags a PostgREST aggregate over a closed column', () => {
    const src = `await supabase.from('employees').select('sss_number.count()')`
    expect(cols(src)).toEqual(['sss_number'])
  })

  it('still treats a real embed as another table', () => {
    const src = `await supabase.from('employees').select('id, detachments!detachment_id(name)')`
    expect(scan(src).length).toBe(0)
  })
})

describe('check-employee-column-reads — unknown tokens', () => {
  it('fails a select token that is not an employees column', () => {
    const src = `await supabase.from('employees').select('id, full_nmae')`
    const v = scan(src)
    expect(v.map((x) => [x.column, x.reason])).toEqual([['full_nmae', 'unknown-column']])
  })

  it('fails an unknown token in a filter, an order and an .or() tree', () => {
    expect(scan(`await supabase.from('employees').select('id').eq('no_such_col', 1)`).map((x) => x.reason)).toEqual(['unknown-column'])
    expect(scan(`await supabase.from('employees').select('id').order('no_such_col')`).map((x) => x.reason)).toEqual(['unknown-column'])
    expect(cols(`await supabase.from('employees').select('id').or('no_such_col.eq.1,full_name.eq.x')`)).toEqual(['no_such_col'])
  })

  it('passes a known derived column on the view that derives it', () => {
    const src = `await supabase.from('v_employees_with_effective_detachment').select('id, effective_detachment_name, experience_ew_days')`
    expect(scan(src)).toEqual([])
    expect(scan(`await supabase.from('v_employee_name_hygiene').select('id, reasons')`)).toEqual([])
    expect(scan(`await supabase.from('v_employee_profile_completeness').select('id, missing')`)).toEqual([])
  })

  it('does not let one view\'s derived column pass on another relation', () => {
    expect(cols(`await supabase.from('employees').select('id, effective_detachment_name')`)).toEqual(['effective_detachment_name'])
    expect(cols(`await supabase.from('v_employee_name_hygiene').select('id, missing')`)).toEqual(['missing'])
  })

  it('passes an alias and a cast and a json path over a real column', () => {
    expect(scan(`await supabase.from('employees').select('id, name:full_name, status::text, previous_guard_codes->>0')`)).toEqual([])
  })

  it('ignores a dotted path into an embedded table and a foreign .or() clause', () => {
    const src = `await supabase.from('employees').select('id, detachments!detachment_id!inner(name, status)').eq('detachments.status', 'x').or('detachments.name.ilike.%a%,full_name.eq.x')`
    expect(scan(src)).toEqual([])
  })

  it('keeps the two placeholder keys in the closed tier', () => {
    expect(scan(`await supabase.from('employees').select('id, placeholder_name_key')`).map((x) => [x.column, x.reason])).toEqual([['placeholder_name_key', 'not-granted']])
    expect(cols(`await supabase.from('employees').select('id').eq('placeholder_open_key', 'k')`)).toEqual(['placeholder_open_key'])
  })

  it('reads a same-file constant interpolated into an employees embed', () => {
    const closed = `const COLS = 'full_name, sss_number'\nawait sb.from('notices').select(\`id, cases(employees(\${COLS}))\`)`
    expect(cols(closed)).toEqual(['sss_number'])
    const typo = `const COLS = 'full_name, nope'\nawait sb.from('notices').select(\`id, cases(employees(\${COLS}))\`)`
    expect(scan(typo).map((x) => x.reason)).toEqual(['unknown-column'])
    expect(scan(`const COLS = 'full_name'\nawait sb.from('notices').select(\`id, cases(employees(\${COLS}))\`)`)).toEqual([])
  })

  it('reports an embed whose columns are interpolated from something it cannot resolve', () => {
    const src = 'await sb.from(\'notices\').select(`id, cases(employees(${cols}))`)'
    expect(scan(src).map((x) => x.reason)).toEqual(['unparseable-select'])
  })
})

describe('check-employee-column-reads — casts', () => {
  it('reads the column under a ::cast instead of mistaking it for an alias', () => {
    expect(cols(`await supabase.from('employees').select('id, sss_number::text')`)).toEqual(['sss_number'])
    expect(cols(`await supabase.from('employees').select('id, ssn:sss_number::text')`)).toEqual(['sss_number'])
  })
})
