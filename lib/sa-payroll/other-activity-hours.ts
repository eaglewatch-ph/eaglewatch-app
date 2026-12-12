// Pure helper: given an other-activity row's start/end dates and hour
// integers, returns the set of (date, hour) cells the activity covers.
// Extracted from grid-builder for testability.
export interface OtherActivityHourInput {
  activity_date: string
  end_date: string | null
  time_in: string  // 'HH:MM' or 'HH:MM:SS'
  time_out: string
}

export interface OtherActivityCell {
  date: string
  hour: number   // 0..23
}

export function otherActivityCells(r: OtherActivityHourInput): OtherActivityCell[] {
  const startDate = r.activity_date
  const endDate = r.end_date ?? startDate
  const startH = parseInt(r.time_in.slice(0, 2), 10)
  const endH = parseInt(r.time_out.slice(0, 2), 10)
  const overnight = endDate > startDate
  const out: OtherActivityCell[] = []
  if (!overnight) {
    for (let h = startH; h <= endH; h++) out.push({ date: startDate, hour: h })
    return out
  }
  for (let h = startH; h <= 23; h++) out.push({ date: startDate, hour: h })
  for (let h = 0; h <= endH; h++) out.push({ date: endDate, hour: h })
  return out
}
