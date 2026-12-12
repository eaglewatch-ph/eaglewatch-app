const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
}

// 3-letter prefix covers all spellings seen in the sheet: Sept->sep, June->jun, July->jul.
function monthFromName(s: string): number | null {
  return MONTHS[s.toLowerCase().slice(0, 3)] ?? null
}

// Validate + zero-pad via a UTC round-trip (rejects Feb 30 etc). Year window
// rejects bare years ('2021') mis-read as Excel serials.
function toIso(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 2015 || y > 2035) return null
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

// Total: any unparsable cell returns null (caller flags the row; never throws).
export function parseSheetDate(raw: string | null | undefined): string | null {
  if (!raw) return null
  const s = raw.trim()
  if (!s || s === '-') return null

  // "May 12, 2025" / "Sept 16, 2021" / "Dec 1 2023"
  let m = s.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})$/)
  if (m) {
    const mo = monthFromName(m[1])
    return mo ? toIso(Number(m[3]), mo, Number(m[2])) : null
  }

  // "1-Nov-2021"
  m = s.match(/^(\d{1,2})-([A-Za-z]{3,9})-(\d{4})$/)
  if (m) {
    const mo = monthFromName(m[2])
    return mo ? toIso(Number(m[3]), mo, Number(m[1])) : null
  }

  // "10/26/21", "11-17-2021" — month-first (US style, matches the sheet);
  // rescue obvious day-first entries like "17-11-2021".
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/)
  if (m) {
    let a = Number(m[1])
    let b = Number(m[2])
    let y = Number(m[3])
    if (y < 100) y += 2000
    if (a > 12 && b <= 12) [a, b] = [b, a]
    return toIso(y, a, b)
  }

  // Excel serial ("44834"); epoch 1899-12-30. toIso's year window rejects junk.
  if (/^\d{4,5}$/.test(s)) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Number(s) * 86400000)
    return toIso(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate())
  }

  return null
}

// Signed calendar-day difference between two YYYY-MM-DD strings (noon-UTC anchor).
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86400000)
}
