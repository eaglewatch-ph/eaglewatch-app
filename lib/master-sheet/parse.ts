import {
  MasterSheetConfigError,
  MasterSheetLayoutError,
  type EducationLevel,
  type Grid,
  type RelieverRatio,
  type SheetRow,
  type SheetStatus,
  type Specs,
  type Uniform,
} from './types'

// Parses the job-specs tab (header rows 1-4, data from row 5) into SheetRows. Columns are found by header text, not letter:
// the owner edits this sheet. A missing header throws MasterSheetLayoutError; nothing is returned in that case.

const NONE = new Set(['', 'n/a', '.', '-'])
const cell = (r: string[] | undefined, i: number): string => (r?.[i] ?? '').toString().trim()
const blank = (v: string): boolean => NONE.has(v.toLowerCase())
const isNone = (v: string): boolean => v !== '' && NONE.has(v.toLowerCase())

function bool(v: string): boolean | null {
  const u = v.toUpperCase()
  return u === 'TRUE' ? true : u === 'FALSE' ? false : null
}
function num(v: string): number | null {
  if (blank(v)) return null
  const n = Number(v.replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}
function timeOf(v: string): string | null {
  const m = /^(\d{1,2}):?(\d{2})\s*H?$/i.exec(v.trim())
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  return h < 24 && mi < 60 ? `${String(h).padStart(2, '0')}:${m[2]}` : null
}
function status(v: string): SheetStatus | null {
  switch (v.trim().toUpperCase()) {
    case 'OPERATIONAL': return 'operational'
    case 'SUB-DETACHMENT': return 'sub'
    case 'SINGLE POST': return 'single_post'
    case 'TERMINATED': return 'terminated'
    default: return null
  }
}

type Cols = {
  status: number; name: number; batch: number; shift: number; schedule: number; dayOff: number; weekly: number; reductions: number; rowId: number
  experience: number; heightSg: number; heightLg: number; edu: Record<EducationLevel, number>; typeA: number; barong: number
  ppe: number; ojtAllowance: number; additional: number; finalBy: number; ojtDays: number
}

const EDU_LEVELS: [EducationLevel, RegExp][] = [
  ['HS', /^hs$/i], ['1st Yr', /^1st/i], ['2nd Yr', /^2nd/i], ['3rd Yr', /^3rd/i], ['4th Yr', /^4th/i],
]

function locate(values: string[][]): Cols {
  const missing: string[] = []
  const find = (rows: number[], test: (t: string) => boolean, label: string, from = 0): number => {
    for (const ri of rows) {
      const row = values[ri] ?? []
      for (let c = from; c < row.length; c++) if (test(cell(row, c))) return c
    }
    missing.push(label)
    return -1
  }
  const eq = (s: string) => (t: string) => t.toLowerCase() === s.toLowerCase()
  const pre = (s: string) => (t: string) => t.toLowerCase().startsWith(s.toLowerCase())
  const top = [0, 1]
  const mid = [2, 1]
  const c: Partial<Cols> = {}
  c.status = find(top, eq('Status'), 'Status')
  c.name = find(top, eq('Detachment'), 'Detachment')
  c.batch = find(top, eq('BATCH'), 'BATCH')
  c.shift = find(top, pre('Shift & Time'), 'Shift & Time')
  c.schedule = find(top, pre('Schedule'), 'Schedule')
  c.dayOff = find(top, pre('Supervisor Day'), 'Supervisor Day-off')
  c.weekly = find(top, pre('Weekly Authorized'), 'Weekly Authorized Manhours')
  c.reductions = find(top, pre('Weekly Reductions'), 'Weekly Reductions')
  c.rowId = find(top, (t) => /row id$/i.test(t), 'Row ID')
  c.experience = find(mid, pre('Experience'), 'Experience (Yrs)')
  const height = find(mid, eq('Height'), 'Height')
  const education = find(mid, eq('Education'), 'Education')
  const uniform = find(mid, eq('Uniform'), 'Uniform')
  c.ppe = find(mid, pre('PPE'), 'PPE / Exposed')
  c.ojtAllowance = find(mid, pre('OJT Allowance'), 'OJT Allowance')
  c.additional = find(mid, pre('Additional Requirements'), 'Additional Requirements Interview')
  c.finalBy = find(mid, pre('Final Interview'), 'Final Interview')
  c.ojtDays = find(mid, pre('OJT (Days'), 'OJT (Days)')
  const sub = [3]
  c.heightSg = height < 0 ? -1 : find(sub, eq('SG'), 'Height SG', height)
  c.heightLg = height < 0 ? -1 : find(sub, eq('LG'), 'Height LG', height)
  const edu = {} as Record<EducationLevel, number>
  for (const [lvl, re] of EDU_LEVELS) edu[lvl] = education < 0 ? -1 : find(sub, (t) => re.test(t), `Education ${lvl}`, education)
  c.edu = edu
  c.typeA = uniform < 0 ? -1 : find(sub, eq('Type A'), 'Uniform Type A', uniform)
  c.barong = uniform < 0 ? -1 : find(sub, eq('Barong'), 'Uniform Barong', uniform)
  if (missing.length) throw new MasterSheetLayoutError(missing)
  return c as Cols
}

function grid(r: string[], at: number): Grid {
  const ds: (number | null)[] = []
  const ns: (number | null)[] = []
  for (let d = 0; d < 7; d++) {
    ds.push(num(cell(r, at + d * 2)))
    ns.push(num(cell(r, at + d * 2 + 1)))
  }
  return { ds, ns }
}

// terminatedFrom = the name prefix of the first terminated row (everything from it to the end is terminated). It is configuration
// (MASTER_SHEET_TERMINATED_FROM, no default) because it is a real client name that must not live in the repo.
export function parseJobSpecs(
  values: string[][],
  terminatedFrom: string | undefined = process.env.MASTER_SHEET_TERMINATED_FROM,
): { rows: SheetRow[]; problems: string[] } {
  const prefix = terminatedFrom?.trim().toLowerCase()
  if (!prefix) throw new MasterSheetConfigError('Master sheet not configured (terminated-rows marker)')
  const c = locate(values)
  const dataStart = 4
  let boundary = -1
  for (let i = dataStart; i < values.length; i++) {
    if (cell(values[i], c.name).toLowerCase().startsWith(prefix)) { boundary = i; break }
  }
  if (boundary < 0) throw new MasterSheetLayoutError(['the row that starts the terminated rows'])

  const rows: SheetRow[] = []
  const problems: string[] = []
  for (let i = dataStart; i < values.length; i++) {
    const r = values[i] ?? []
    const name = cell(r, c.name)
    if (name === '') continue
    const errors: string[] = []
    const st = status(cell(r, c.status))
    if (st === null) errors.push(`Status "${cell(r, c.status)}" is not one the app knows`)
    const terminated = i >= boundary || st === 'terminated'
    const sched = num(cell(r, c.schedule))
    const batch = num(cell(r, c.batch))
    const ojtRaw = cell(r, c.ojtDays)
    let ojtDays: number | null = null
    if (!blank(ojtRaw)) {
      const n = num(ojtRaw)
      if (n !== null && Number.isInteger(n) && n >= 0 && n <= 60) ojtDays = n
      else errors.push(`OJT days "${ojtRaw}" is not a number of days`)
    }
    const lg = cell(r, c.heightLg)
    const levels = EDU_LEVELS.filter(([lvl]) => bool(cell(r, c.edu[lvl])) === true).map(([lvl]) => lvl)
    const typeA = bool(cell(r, c.typeA))
    const barong = bool(cell(r, c.barong))
    const uniform: Uniform | null = typeA && barong ? 'Type A, Barong' : typeA ? 'Type A' : barong ? 'Barong' : null
    const dayOff = cell(r, c.dayOff)
    const none = ([
      ['min_years_experience', c.experience], ['height_req', c.heightSg], ['additional_req', c.additional],
      ['final_interview_by', c.finalBy], ['ojt_days', c.ojtDays],
    ] as const).filter(([, at]) => isNone(cell(r, at))).map(([field]) => field)
    const specs: Specs = {
      ...(none.length ? { none } : {}),
      experienceYears: num(cell(r, c.experience)),
      heightSg: blank(cell(r, c.heightSg)) ? null : cell(r, c.heightSg),
      heightLg: lg === '' || isNone(lg) ? null : lg,
      ladyGuardRequired: lg === '' ? null : isNone(lg) ? false : true,
      education: levels.length ? levels : null,
      uniform,
      ppeExposed: bool(cell(r, c.ppe)),
      ojtAllowance: bool(cell(r, c.ojtAllowance)),
      additionalInterview: blank(cell(r, c.additional)) ? null : cell(r, c.additional),
      finalInterviewBy: blank(cell(r, c.finalBy)) ? null : cell(r, c.finalBy),
      ojtDays,
    }
    const rowId = cell(r, c.rowId)
    rows.push({
      rowNumber: i + 1,
      rowId: rowId === '' ? null : rowId,
      // A Status the app does not know fails closed: the row is kept (with its error) but is not live, so it is neither paired nor imported.
      status: terminated ? 'terminated' : (st ?? 'operational'),
      isLive: !terminated && st !== null,
      name,
      batch: batch !== null && Number.isInteger(batch) ? batch : null,
      relieverRatio: sched === 4 || sched === 5 || sched === 6 ? (`${sched}:1` as RelieverRatio) : null,
      dsCount: num(cell(r, c.shift)),
      nsCount: num(cell(r, c.shift + 2)),
      dsIn: timeOf(cell(r, c.shift + 1)),
      nsOut: timeOf(cell(r, c.shift + 3)),
      supervisorDayOff: dayOff === '' ? null : isNone(dayOff) ? 'none' : dayOff,
      weekly: grid(r, c.weekly),
      reductions: grid(r, c.reductions),
      specs,
      errors,
    })
  }
  // A Row ID is counted over ALL rows (live and terminated), as the suggestions, the preview and the link RPC do.
  const counts = new Map<string, number>()
  for (const x of rows) if (x.rowId) counts.set(x.rowId, (counts.get(x.rowId) ?? 0) + 1)
  for (const x of rows.filter((y) => y.isLive)) {
    if (!x.rowId) problems.push(`Row ${x.rowNumber} (${x.name}) has no Row ID`)
    else if ((counts.get(x.rowId) ?? 0) > 1) problems.push(`Row ${x.rowNumber} (${x.name}) repeats Row ID ${x.rowId}`)
  }
  return { rows, problems }
}
