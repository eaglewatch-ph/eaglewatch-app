// Pure — when was the uploaded file saved, and is that older than the live store data? An older file
// applied by mistake rolls stores back to what they held before. No server imports: client + tests safe.
import { phtDateOf } from '@/lib/datetime/pht'

/** Where the file's saved date came from, most trustworthy first. */
export type FileDateBasis = 'workbook' | 'browser' | 'file-name'
export type FileSaved = { fileSavedAt: string; basis: FileDateBasis }

/** The warning the preview shows and the commit enforces. */
export type OlderFile = {
  fileSavedAt: string
  basis: FileDateBasis
  /** The newer instant on the live data: the newest committed import's file date (or its commit time), or the newest manual edit. */
  liveAsOf: string
  liveBasis: 'import' | 'manual-edit'
}

const DAY_MS = 24 * 3600 * 1000
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const MONTH = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)'
const monthIndex = (token: string): number => MONTHS.findIndex((m) => m.startsWith(token.slice(0, 3)))

// Noon UTC of a real calendar date (null for 30 February and the like), the anchor for a date with no time.
function noonUtc(y: number, m: number, d: number): string | null {
  if (y < 2000 || y > 2100) return null
  const t = new Date(Date.UTC(y, m, d, 12))
  return t.getUTCMonth() === m && t.getUTCDate() === d ? t.toISOString() : null
}

/** A date written in the file name: "2026-09-15", "20260915", "15 September 2026", "September 15, 2026" give that
 *  day; "as of May 2026" / "September 2026" give the LAST day of the month (the file was saved some time in it,
 *  and a false "older" warning is worse than a missed one). A month with no year is unknown (null). The result
 *  is noon UTC of the day (invariant #5). With `nowMs`, a month-only name for the CURRENT PHT month gives today (the last day of
 *  the month is still ahead, and `plausibleInstant` would drop it as a future date, leaving the file undated). */
export function dateFromFileName(fileName: string, nowMs?: number): string | null {
  const name = (fileName ?? '').toLowerCase().replace(/\.[a-z0-9]{2,4}$/, '').replace(/_+/g, ' ')
  let m = name.match(/(?<!\d)(20\d\d)[-./ ](\d{1,2})[-./ ](\d{1,2})(?!\d)/)
  if (m) { const r = noonUtc(+m[1], +m[2] - 1, +m[3]); if (r) return r }
  m = name.match(/(?<!\d)(20\d\d)(\d\d)(\d\d)(?!\d)/)
  if (m) { const r = noonUtc(+m[1], +m[2] - 1, +m[3]); if (r) return r }
  m = name.match(new RegExp(`(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?[ ,.-]+${MONTH}\\b[ ,.-]+(20\\d\\d)(?!\\d)`))
  if (m) { const r = noonUtc(+m[3], monthIndex(m[2]), +m[1]); if (r) return r }
  m = name.match(new RegExp(`\\b${MONTH}\\b[ .-]+(\\d{1,2})(?:st|nd|rd|th)?,?[ .-]+(20\\d\\d)(?!\\d)`))
  if (m) { const r = noonUtc(+m[3], monthIndex(m[1]), +m[2]); if (r) return r }
  m = name.match(new RegExp(`\\b${MONTH}\\b[ ,.-]*(20\\d\\d)(?!\\d)`))
  if (m) {
    const mi = monthIndex(m[1]); const y = +m[2]
    if (nowMs !== undefined) {
      const today = phtDateOf(new Date(nowMs).toISOString())
      if (+today.slice(0, 4) === y && +today.slice(5, 7) - 1 === mi) return noonUtc(y, mi, +today.slice(8, 10))
    }
    return noonUtc(y, mi, new Date(Date.UTC(y, mi + 1, 0)).getUTCDate())
  }
  return null
}

/** A candidate instant is believable when it parses, is not before 2000 and is not more than a day in the
 *  future (a wrong clock or a hand-edited request). Returns its ISO string, else null. */
export function plausibleInstant(value: unknown, nowMs: number): string | null {
  const t = value instanceof Date ? value.getTime() : typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (!Number.isFinite(t) || t < Date.UTC(2000, 0, 1) || t > nowMs + DAY_MS) return null
  return new Date(t).toISOString()
}

/** The file's saved date: workbook properties, else the browser's File.lastModified (ms epoch), else a date in
 *  the file name, else unknown. `nowMs` is passed in, never read here. */
export function resolveFileSaved(input: { workbookDate?: Date | null; browserModified?: unknown; fileName: string; nowMs: number }): FileSaved | null {
  const wb = plausibleInstant(input.workbookDate, input.nowMs)
  if (wb) return { fileSavedAt: wb, basis: 'workbook' }
  const br = plausibleInstant(input.browserModified, input.nowMs)
  if (br) return { fileSavedAt: br, basis: 'browser' }
  const fn = dateFromFileName(input.fileName, input.nowMs)
  const fnOk = fn ? plausibleInstant(new Date(fn), input.nowMs) : null
  return fnOk ? { fileSavedAt: fnOk, basis: 'file-name' } : null
}

/** True when the file was saved before the live data's "as of". A date taken from the file name is a day, not
 *  an instant, so a name-dated file is only older when its PHT day is before the live day. */
export function isOlderThanLive(file: FileSaved, live: { at: string; dayOnly?: boolean }): boolean {
  if (file.basis === 'file-name' || live.dayOnly) return phtDateOf(file.fileSavedAt) < phtDateOf(live.at)
  return new Date(file.fileSavedAt).getTime() < new Date(live.at).getTime()
}

/** Picks the newer of the two live "as of" candidates (either may be absent) and builds the warning, or null. */
export function compareWithLive(
  file: FileSaved | null,
  imported: { at: string; dayOnly?: boolean } | null,
  manualEdit: { at: string } | null,
): OlderFile | null {
  if (!file) return null
  const candidates = [
    imported && { ...imported, liveBasis: 'import' as const },
    manualEdit && { at: manualEdit.at, dayOnly: false, liveBasis: 'manual-edit' as const },
  ].filter((c): c is NonNullable<typeof c> => !!c && isOlderThanLive(file, c))
  if (candidates.length === 0) return null
  const newest = candidates.reduce((a, b) => (new Date(b.at).getTime() > new Date(a.at).getTime() ? b : a))
  return { fileSavedAt: file.fileSavedAt, basis: file.basis, liveAsOf: newest.at, liveBasis: newest.liveBasis }
}
