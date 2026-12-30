export type DmcPeriodType = 'payroll' | 'billing' | 'beyond_12h'

export type DmcEntry = {
  guard_id: string
  detachment_id: string
  work_date: string            // 'YYYY-MM-DD'
  hours_rendered: number | null
  hours_worked: number | null
  status: string               // 'day_off' marks a scheduled day-off
  is_extension: boolean
  shift: string | null
  employees: {
    guard_code: string | null
    first_name: string | null
    middle_name: string | null
    last_name: string | null
    shift: string | null
  }
}

export type DmcShift = 'DS' | 'NS'

export type DmcGuardRow = {
  guardId: string
  guardCode: string
  last: string
  first: string
  mi: string
  shift: DmcShift | 'DS/NS'    // DS/NS = worked both in the period
  byDate: Record<string, number | null>  // null = scheduled day-off
  shiftByDate?: Record<string, DmcShift | null>  // dates with hours, null = shift not recorded; absent on charts saved before the Day/Night sections
  reg: number
  ot: number
  total: number
}

export type BeyondTwelveCase = {
  guardId: string
  guardCode: string
  name: string
  workDate: string
  rendered: number
  excess: number               // rendered - 12
}

export type DmcAggregate = {
  guards: DmcGuardRow[]
  beyond: BeyondTwelveCase[]
  dailyTotals: Record<string, number>  // work_date -> Σ rendered that day
  /** guardId -> date -> the shift on the duty rows themselves (no profile fill), null = a row there has none. For the drift check; not printed. */
  recordedShifts: Record<string, Record<string, DmcShift | null>>
}
