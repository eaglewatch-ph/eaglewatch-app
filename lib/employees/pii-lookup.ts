// The ONE place the app reads a PII column of public.employees for somebody
// other than the caller themselves.
//
// WHY THIS EXISTS. `20260908030000_employees_column_grant.sql` replaced the
// table-wide SELECT grant on `employees` with a column grant, and its successor
// closes the home-address / contact / birth-date tier as well. `authenticated`
// is ONE Postgres role covering guards, supervisors, SAs and admins, so a
// column cannot be open to an admin and closed to a guard: the only way an
// admin surface can keep reading a closed column is to read it with the
// SERVICE-ROLE client, which column grants do not apply to.
//
// Before this helper existed the alternative was a `createAdminClient()` and a
// `// pii-read: service-role` marker at each of ~40 call sites. Concentrating
// them here means there is a single line for a reviewer to audit, a single
// place the column list is typed, and — because most call sites need the PII
// as an ENRICHMENT of a query on some other table — it lets the parent query
// stay on the session client, so RLS still applies to `awol_cases`,
// `guard_movement_reports`, `guard_soundoffs` and the rest. Moving those whole
// queries to the service role to get at an embedded `contact_number` would
// have quietly deleted their row-level protection.
//
// THIS HELPER DOES NOT AUTHORIZE ANYTHING. It bypasses RLS and every column
// grant. The caller must already have gated the request; `gate` records which
// check did it, so `grep -n "loadEmployeePii(" -A 3` reads as an audit list.
// It is never sent to the database and never rendered.
import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

/**
 * The employees columns `authenticated` may NOT select. Mirrors the closed
 * tier of lib/employees/authenticated-columns.ts: a column named here must be
 * absent from AUTHENTICATED_EMPLOYEE_COLUMNS, and the grant migration asserts
 * both halves against the live catalog.
 */
export const EMPLOYEE_PII_COLUMNS = [
  // home address + geocode
  'street', 'barangay', 'city', 'province',
  'address_street', 'address_barangay', 'address_city', 'address_postal_code',
  'latitude', 'longitude', 'geocode_precision', 'geocoded_at',
  'address_fix_note', 'address_fix_dismissed_at',
  'travel_grade_admin', 'travel_grade_admin_at', 'travel_grade_admin_context',
  // contact + identity details
  'contact_number', 'email', 'emails', 'birth_date', 'gender', 'civil_status', 'religion',
  // accessibility / travel
  'mode_of_transportation', 'travel_time', 'travel_time_home', 'travel_time_to_detachment',
  'children_visit_frequency', 'spouse_visit_frequency',
  // roster / fit attributes
  'height_feet', 'height_inches', 'educational_attainment', 'recruitment_benefit_used',
  // HR notes
  'remarks', 'remarks_updated_at',
] as const

export type EmployeePiiColumn = (typeof EMPLOYEE_PII_COLUMNS)[number]

/**
 * Column types read from prod's catalog (information_schema.columns), not
 * guessed: `latitude`/`longitude` are float8 and `height_*` int4 (so they
 * arrive as numbers), `emails` is text[], `recruitment_benefit_used` is a
 * boolean, and the four timestamptz columns plus the `date` arrive as strings.
 */
export interface EmployeePiiFields {
  street: string | null
  barangay: string | null
  city: string | null
  province: string | null
  address_street: string | null
  address_barangay: string | null
  address_city: string | null
  address_postal_code: string | null
  latitude: number | null
  longitude: number | null
  geocode_precision: string | null
  geocoded_at: string | null
  address_fix_note: string | null
  address_fix_dismissed_at: string | null
  travel_grade_admin: string | null
  travel_grade_admin_at: string | null
  travel_grade_admin_context: string | null
  contact_number: string | null
  email: string | null
  emails: string[] | null
  birth_date: string | null
  gender: string | null
  civil_status: string | null
  religion: string | null
  mode_of_transportation: string | null
  travel_time: string | null
  travel_time_home: string | null
  travel_time_to_detachment: string | null
  children_visit_frequency: string | null
  spouse_visit_frequency: string | null
  height_feet: number | null
  height_inches: number | null
  educational_attainment: string | null
  recruitment_benefit_used: boolean | null
  remarks: string | null
  remarks_updated_at: string | null
}

/**
 * Read `columns` for `ids` with the service-role client, keyed by employee id.
 *
 * Chunked via `selectAllInChunks`, which both splits the `.in()` filter (URL
 * length) and pages each chunk past PostgREST's 1000-row cap, and THROWS on a
 * failed chunk. That is deliberate: a silently-dropped chunk would render as a
 * guard with a blank phone number rather than as an error, which is the same
 * symptom the chunking exists to prevent.
 *
 * @param ids      employee ids; duplicates and nulls are the caller's to filter
 * @param columns  which PII columns to read — ask for what you render, no more
 * @param gate     the authorization check the caller already passed, for review
 */
export async function loadEmployeePii<C extends EmployeePiiColumn>(
  ids: readonly (string | null | undefined)[],
  columns: readonly C[],
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- review affordance; see the header
  gate: string,
): Promise<Map<string, Pick<EmployeePiiFields, C>>> {
  const unique = [...new Set(ids.filter((id): id is string => !!id))]
  const out = new Map<string, Pick<EmployeePiiFields, C>>()
  if (unique.length === 0 || columns.length === 0) return out

  // Cast here, not at the `.from(` below: `lint:employee-columns` honours the
  // `pii-read:` marker only on the line IMMEDIATELY above `.from(`, and an
  // `eslint-disable-next-line` needs that same slot. Only one of them can have
  // it, so the cast is hoisted and the marker keeps the line.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const select = ['id', ...columns].join(', ')

  // 🚨 CONCURRENCY IS BOUNDED ON PURPOSE. `selectAllInChunks` chunks the
  // `.in()` at 50 ids and fires EVERY chunk through one `Promise.all`, so the
  // biggest callers here — the Slot Linking worklist (~11.3k ids) and the
  // master-lists slot picker (~1.7k) — would open 227 and 35 simultaneous
  // service-role requests on a single page render. It also throws on the first
  // failed chunk, so one rate-limited request out of 227 takes down the whole
  // page. Windowing costs a few extra round-trips and removes both. The window
  // mirrors `fetchPool`'s in lib/slot-linking/load.ts.
  //
  // Callers that want the WHOLE table should use `loadAllEmployeePii` instead —
  // 12 paged reads beats 227 chunked ones by an order of magnitude.
  const chunks: string[][] = []
  for (let i = 0; i < unique.length; i += ID_CHUNK) chunks.push(unique.slice(i, i + ID_CHUNK))

  for (let i = 0; i < chunks.length; i += CHUNK_WINDOW) {
    const batches = await Promise.all(
      chunks.slice(i, i + CHUNK_WINDOW).map((chunk) =>
        selectAllInChunks<{ id: string } & Pick<EmployeePiiFields, C>>(
          chunk,
          // pii-read: service-role — the app's single service-role employees read; each caller passes the gate that authorized it.
          (c) => admin.from('employees').select(select).in('id', c),
        ),
      ),
    )
    for (const rows of batches) {
      for (const row of rows) {
        const { id, ...fields } = row
        out.set(id, fields as Pick<EmployeePiiFields, C>)
      }
    }
  }
  return out
}

/** Ids per `.in()` request — the repo-wide ceiling (CLAUDE.md: never 100+). */
const ID_CHUNK = 50
/** Simultaneous in-flight requests, for both helpers below. */
const CHUNK_WINDOW = 6
/** Rows per page for the unfiltered read — PostgREST's own server-side cap. */
const PAGE = 1000

/**
 * Narrows the unfiltered read below to a subset of `employees`, expressed as
 * PostgREST filters on the query the helper has already built.
 *
 * WHY A CALLBACK rather than a declarative filter argument. The callers that
 * want this ALREADY run the same predicate over `employees` on the session
 * client to get their roster — a slot picker asks for "every current guard",
 * then wants those guards' phone numbers. Two hand-written copies of one
 * predicate is a drift hazard: widen the roster query and the enrichment
 * quietly stops covering the rows it added, which renders as a blank phone
 * rather than an error. Passing the predicate itself lets a caller define it
 * ONCE and apply it to both queries.
 *
 * The builder is `any` for the same reason the clients below are: the
 * service-role client is untyped here on purpose, so the closed columns never
 * enter the generated Database types.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EmployeeQueryNarrowing = (query: any) => any

/**
 * Every employee's `columns`, keyed by id — optionally narrowed by `narrow`.
 *
 * For a caller that enriches the whole employees table, this is the right
 * shape: ~12 paged reads instead of ~227 chunked ones. `loadEmployeePii` is
 * still correct there, just far more expensive, so prefer this whenever the id
 * list IS "all of them".
 *
 * `narrow` extends that to "all of them, for some server-side predicate" — the
 * shape a roster page actually has. The master-lists slot picker is the worked
 * example, measured against live PostgREST on 2026-09-09: its 1,808 active
 * guards cost 37 requests as chunked id lists, 6 through this helper with the
 * roster's own `employee_type`/`status` predicate, and 12 without it (reading
 * all 11,345 employees, 9,537 of them rows the picker will never show). Ask
 * the database to do the filtering.
 *
 * A narrowed read returns only matching rows, so a caller must treat a missing
 * id as "no PII", exactly as it would for an employee with a null column.
 *
 * Paging is offset-based over a unique `id` sort, so pages can neither overlap
 * nor skip (CLAUDE.md: never page a query whose ORDER BY isn't unique). A
 * failed page throws, for the same reason a failed chunk does.
 *
 * @param columns which PII columns to read — ask for what you render, no more
 * @param gate    the authorization check the caller already passed, for review
 * @param narrow  optional server-side predicate; share it with the caller's
 *                own roster query rather than writing it out twice
 */
export async function loadAllEmployeePii<C extends EmployeePiiColumn>(
  columns: readonly C[],
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- review affordance; see the header
  gate: string,
  narrow?: EmployeeQueryNarrowing,
): Promise<Map<string, Pick<EmployeePiiFields, C>>> {
  const out = new Map<string, Pick<EmployeePiiFields, C>>()
  if (columns.length === 0) return out
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const select = ['id', ...columns].join(', ')

  for (let from = 0; ; from += PAGE * CHUNK_WINDOW) {
    const pages = await Promise.all(
      Array.from({ length: CHUNK_WINDOW }, (_, i) => from + i * PAGE).map(async (start) => {
        const base = admin
          // pii-read: service-role — the id-list-free variant of the read above; the caller's gate is recorded in `gate`.
          .from('employees')
          .select(select)
        // The narrowing goes on BEFORE the ordering and the range: `.order('id')`
        // is what makes offset paging total, so it has to be the last word on
        // the query, not something a caller's predicate can be appended after.
        const scoped = narrow ? narrow(base) : base
        const { data, error } = await scoped
          .order('id')
          .range(start, start + PAGE - 1)
        if (error) throw new Error(`loadAllEmployeePii: ${error.message}`)
        return (data ?? []) as ({ id: string } & Pick<EmployeePiiFields, C>)[]
      }),
    )
    for (const rows of pages) {
      for (const row of rows) {
        const { id, ...fields } = row
        out.set(id, fields as Pick<EmployeePiiFields, C>)
      }
    }
    // A short final window means the table is exhausted.
    if (pages.some((p) => p.length < PAGE)) break
  }
  return out
}

/** Roster-safe identity of an employee found by a PII lookup. */
export interface EmployeeIdentity {
  id: string
  full_name: string | null
  employee_type: string
}

/**
 * Employees whose `email` or `emails` array holds `email`, case-insensitively.
 *
 * The reverse direction of the helpers above: the CLOSED column is the filter,
 * not the payload. A WHERE on a closed column returns 42501 exactly like
 * selecting one, so a duplicate-email pre-check cannot run on the session
 * client at all — but it must still cover the whole table, not just rows some
 * other filter already found. Only roster-safe identity comes back; the email
 * itself never leaves this function.
 *
 * Both columns are checked because that is what
 * `check_employee_email_uniqueness` enforces on write — matching one and not
 * the other would let the pre-check pass and the INSERT still fail.
 *
 * 🚨 Two queries rather than one `.or()`: an `.or()` splits its logic tree on
 * commas INSIDE a value, and an email address is caller-supplied text.
 *
 * @param email the address to look for; compared lower-cased and trimmed
 * @param gate  the authorization check the caller already passed, for review
 */
export async function findEmployeesByEmail(
  email: string,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- review affordance; see the header
  gate: string,
): Promise<EmployeeIdentity[]> {
  const needle = email.trim().toLowerCase()
  if (!needle) return []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const cols = 'id, full_name, employee_type'
  const [primary, secondary] = await Promise.all([
    // `ilike` with no wildcard is an exact, case-insensitive match — the
    // `lower(trim(...))` the trigger applies, expressed in PostgREST.
    // pii-read: service-role — filters on the closed `email` column; the caller's gate is recorded in `gate`.
    admin.from('employees').select(cols).ilike('email', needle),
    // pii-read: service-role — same, over the `emails` array.
    admin.from('employees').select(cols).contains('emails', [needle]),
  ])
  if (primary.error) throw new Error(`findEmployeesByEmail: ${primary.error.message}`)
  if (secondary.error) throw new Error(`findEmployeesByEmail: ${secondary.error.message}`)

  const out = new Map<string, EmployeeIdentity>()
  for (const r of [...(primary.data ?? []), ...(secondary.data ?? [])] as EmployeeIdentity[]) {
    out.set(r.id, r)
  }
  return [...out.values()]
}

/**
 * Every employee holding ANY of `emails` — the plural form, because the
 * DEFINER trigger `check_employee_email_uniqueness` enforces the UNION of
 * `NEW.email` and `NEW.emails[]`, not the scalar column alone. A caller that
 * pre-checks only `email` refuses the obvious duplicate and lets a collision
 * on a secondary address through to a raw database error.
 *
 * One `findEmployeesByEmail` per distinct address rather than a single
 * batched filter: the scalar arm needs `ilike` for case-insensitivity, which
 * has no set-valued form, and the `.or()` that would express it splits its
 * logic tree on a comma inside a value — and these values are caller-supplied
 * text. The address count here is the size of one person's email list.
 *
 * @param emails addresses to look for; blank and duplicate entries are dropped
 * @param gate   the authorization check the caller already passed, for review
 */
export async function findEmployeesByEmails(
  emails: readonly (string | null | undefined)[],
  gate: string,
): Promise<EmployeeIdentity[]> {
  // Normalized here so the SET collapses "a@b" and " A@B " into one lookup;
  // findEmployeesByEmail normalizes again for the match itself.
  const needles = [...new Set(
    emails.map((e) => (e ?? '').trim().toLowerCase()).filter(Boolean),
  )]
  if (!needles.length) return []
  const found = await Promise.all(needles.map((n) => findEmployeesByEmail(n, gate)))
  const out = new Map<string, EmployeeIdentity>()
  for (const r of found.flat()) out.set(r.id, r)
  return [...out.values()]
}

/**
 * Single-row convenience over `loadEmployeePii`. Returns null when the id does
 * not exist, matching `.maybeSingle()`.
 *
 * With `narrow` (a roster predicate such as the picker's `activeGuards`) it is ONE
 * request: the id and the predicate in the same statement, so a row the predicate
 * excludes comes back null. Without it, the read goes through `loadEmployeePii`.
 */
export async function loadOneEmployeePii<C extends EmployeePiiColumn>(
  id: string | null | undefined,
  columns: readonly C[],
  gate: string,
  narrow?: EmployeeQueryNarrowing,
): Promise<Pick<EmployeePiiFields, C> | null> {
  if (!id) return null
  if (!narrow) {
    const map = await loadEmployeePii([id], columns, gate)
    return map.get(id) ?? null
  }
  if (columns.length === 0) return null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const base = admin
    // pii-read: service-role — the narrowed single-row variant of the reads above; the caller's gate is recorded in `gate`.
    .from('employees')
    .select(['id', ...columns].join(', '))
    .eq('id', id)
  const { data, error } = await narrow(base).maybeSingle()
  if (error) throw new Error(`loadOneEmployeePii: ${error.message}`)
  if (!data) return null
  const { id: _id, ...fields } = data as { id: string } & Pick<EmployeePiiFields, C>
  return fields as Pick<EmployeePiiFields, C>
}
