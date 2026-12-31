// Pure, dependency-free humaniser for the common cron expressions used by our
// scheduled jobs. Times are stored in UTC (vercel.json / cron.job.schedule) and
// displayed in PHT (Asia/Manila = UTC+8, no DST). Falls back to the raw
// expression for any shape it doesn't specifically recognise (never throws).
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** UTC hour:min → PHT "HH:MM" (adds 8h, wraps past midnight; day-of-week shifts
 *  are reflected only in the weekly label's day list, which we recompute below). */
function toPhtHhmm(hUtc: number, m: number): string {
  const h = (hUtc + 8) % 24
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

/** Shift a UTC day-of-week (0=Sun..6=Sat) to PHT given the UTC hour (a +8h shift
 *  rolls to the next day when the UTC hour is >= 16). */
function phtDow(dowUtc: number, hUtc: number): number {
  return hUtc + 8 >= 24 ? (dowUtc + 1) % 7 : dowUtc
}

export function describeSchedule(expr: string): string {
  const parts = expr.trim().split(/\s+/)
  if (parts.length !== 5) return expr
  const [min, hr, dom, mon, dow] = parts

  // every-N-minutes: "*/N * * * *"
  const everyMin = /^\*\/(\d+)$/.exec(min)
  if (everyMin && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
    return `Every ${everyMin[1]} min`
  }
  // hourly: "0 * * * *"
  if (min === '0' && hr === '*' && dom === '*' && mon === '*' && dow === '*') {
    return 'Hourly'
  }

  const m = Number(min)
  const h = Number(hr)
  const timeOk = Number.isInteger(m) && Number.isInteger(h) && m >= 0 && m < 60 && h >= 0 && h < 24

  // daily at one or more fixed times: "M H[,H...] * * *", listed in PHT order
  const hours = hr.split(',').map(Number)
  if (/^\d+(,\d+)*$/.test(hr) && hours.every((x) => x < 24) && Number.isInteger(m) && m >= 0 && m < 60 && dom === '*' && mon === '*' && dow === '*') {
    return `Daily ${hours.map((x) => toPhtHhmm(x, m)).sort().join(', ')} PHT`
  }
  // weekly on one or more days: "M H * * D[,D...]" (numeric DOW list)
  if (timeOk && dom === '*' && mon === '*' && /^\d+(,\d+)*$/.test(dow)) {
    const days = dow.split(',').map(Number)
    if (days.every((d) => d >= 0 && d <= 6)) {
      const labels = [...new Set(days.map((d) => DOW[phtDow(d, h)]))]
      return `Weekly (${labels.join(', ')}) ${toPhtHhmm(h, m)} PHT`
    }
  }
  return expr // unrecognised — show the raw expression
}
