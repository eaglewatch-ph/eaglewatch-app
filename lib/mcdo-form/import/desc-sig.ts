// Description fingerprint for the looser duplicate matcher (issue #2387). Pure and client-safe: the SAME code runs in the admin's browser
// (reduce-workbook.ts, for McDo's EAGLEWATCH rows) and on the server (loose.ts, for our UIRs), so the same text gives the same hashes.
// No narrative text ever leaves this module: it returns hashes of word 3-shingles (a bottom-k MinHash sketch) and the normalised numbers,
// times and amounts the text mentions. FORMAT IS FROZEN: signed 32-bit hashes, ascending numeric order, at most `SIG_K`, `FORMAT_VERSION` stored.

/** Stored with every fingerprint (`mcdo_form_import_rows.desc_format`); a different value is never compared. 2: number-reading rules changed (R6-B1). */
export const FORMAT_VERSION = 2
/** Bottom-k size: the smallest `SIG_K` distinct shingle hashes. */
export const SIG_K = 64
/** At most this many distinct numeric tokens; more flags `numsOverflow` and the text never loose-matches. */
export const MAX_NUMS = 32
/** Fewer distinct shingles than this is too short to say anything (boilerplate, "see attached"): no signature. */
export const MIN_SHINGLES = 5

export interface Fingerprint {
  /** Signed 32-bit hashes, strictly ascending, at most `SIG_K`; empty when the text is unusable. */
  sig: number[]
  /** Sorted unique normalised numeric tokens ("19:00", "1500", "2"); at most `MAX_NUMS`. */
  nums: string[]
  /** More than `MAX_NUMS` distinct numeric tokens: never matched. */
  numsOverflow: boolean
}

export const EMPTY_FINGERPRINT: Fingerprint = { sig: [], nums: [], numsOverflow: false }

// Words that carry no identity: English and Taglish fillers.
const STOP_WORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'is', 'was', 'were', 'be', 'been', 'it', 'this', 'that', 'there',
  'as', 'from', 'we', 'our', 'i', 'he', 'she', 'they', 'his', 'her', 'their', 'po', 'opo', 'ang', 'ng', 'sa', 'na', 'at', 'ay', 'mga', 'ko', 'namin',
  'din', 'rin', 'lang', 'naman', 'yung', 'yong', 'si', 'ni', 'kay', 'pa', 'daw', 'raw', 'ito', 'iyon', 'ung',
])

// A whole description that is only a template answer is not evidence of anything.
const TEMPLATES = new Set([
  'na', 'n a', 'none', 'no report', 'see above', 'same as above', 'see attached', 'as stated', 'as per report', 'refer to attached', 'no comment',
  'no data', 'nothing to report', 'for monitoring', 'for follow up',
])

const fold = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase()

const pad2 = (n: number): string => String(n).padStart(2, '0')
const hhmm = (h: number, m: number): string | null => (Number.isInteger(h) && Number.isInteger(m) && h >= 0 && h <= 23 && m >= 0 && m <= 59 ? `${pad2(h)}:${pad2(m)}` : null)

/** 12-hour clock to 24-hour hour; null when out of range. */
function to24(h: number, meridiem: string | undefined): number | null {
  if (!meridiem) return h
  if (h < 1 || h > 12) return null
  const pm = meridiem.startsWith('p')
  return h % 12 + (pm ? 12 : 0)
}

/**
 * The numeric facts of a text: times normalised to `HH:MM` (7pm, 7:30 pm, 19:00, 1900 hrs),
 * everything else as a plain number with thousands separators stripped and trailing decimal zeros dropped. Sorted, unique.
 * A dotted value with no am/pm ("15.00") and a bare 4-digit value with no hrs/h suffix ("1500") are amounts, not times: they keep their number
 * identity, so 15.00 and 1500 never compare equal. A number the format cannot hold sets `overflow` (never loose-matched) instead of vanishing.
 */
export function extractNumbers(text: string): { nums: string[]; overflow: boolean } {
  let rest = fold(text)
  const found = new Set<string>()
  let unrepresentable = false
  // `keepRejected`: a match the reader refuses ("25.00" is not a clock time) stays in the text for the later passes instead of being blanked.
  const take = (re: RegExp, read: (m: RegExpExecArray) => string | null, keepRejected = false): void => {
    rest = rest.replace(re, (...args) => {
      const m = args.slice(0, args.length - 2) as unknown as RegExpExecArray
      const t = read(m)
      if (t === null) return keepRejected ? String(args[0]) : ' '.repeat(String(args[0]).length)
      found.add(t)
      return ' '
    })
  }
  // 7:30 pm / 19:00 / 7.30pm (a dotted value needs am/pm: "15.00" is an amount)
  take(/\b(\d{1,2})[:.](\d{2})\s*(a\.?m\.?|p\.?m\.?)?(?!\d)/g, (m) => {
    const mer = m[3]?.replace(/\./g, '')
    if (!mer && m[0].includes('.')) return null
    const h = to24(Number(m[1]), mer)
    return h === null ? null : hhmm(h, Number(m[2]))
  }, true)
  // 7pm
  take(/\b(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)(?![a-z])/g, (m) => {
    const h = to24(Number(m[1]), m[2].replace(/\./g, ''))
    return h === null ? null : hhmm(h, 0)
  }, true)
  // 1900 hrs / 1900h (a bare 4-digit value is a number, not a time)
  take(/(?<![\d.,])([01]\d|2[0-3])([0-5]\d)\s*(?:hrs?|hours?|h)(?![a-z\d])(?![.,]\d)/g, (m) => hhmm(Number(m[1]), Number(m[2])))
  const flagUnrepresentable = (): null => {
    unrepresentable = true
    return null
  }
  // the rest: integers and decimals, "1,500.50" -> "1500.5"
  take(/\d[\d,]*(?:\.\d+)?/g, (m) => {
    const raw = m[0].replace(/,/g, '')
    if (!/^\d+(\.\d+)?$/.test(raw) || raw.length > 19) return flagUnrepresentable()
    const [int, dec] = raw.split('.')
    const cleanInt = int.replace(/^0+(?=\d)/, '')
    const cleanDec = (dec ?? '').replace(/0+$/, '')
    if (cleanInt.length > 12 || cleanDec.length > 6) return flagUnrepresentable()
    return cleanDec ? `${cleanInt}.${cleanDec}` : cleanInt
  })
  const nums = [...found].sort()
  return { nums: nums.slice(0, MAX_NUMS), overflow: unrepresentable || nums.length > MAX_NUMS }
}

/** Lower-case words with punctuation and digits removed, stop words dropped. */
export function descriptionWords(text: string): string[] {
  return fold(text)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .split(/[^a-z]+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w))
}

/** FNV-1a over UTF-16 code units, as a SIGNED 32-bit integer (what `integer[]` stores). */
export function fnv1a32(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h | 0
}

/** The fingerprint of one description text. Unusable text (empty, a template, too few distinct shingles) gives an empty `sig`. */
export function fingerprint(text: string | null | undefined): Fingerprint {
  if (!text) return EMPTY_FINGERPRINT
  const { nums, overflow } = extractNumbers(text)
  const words = descriptionWords(text)
  if (TEMPLATES.has(words.join(' ')) || TEMPLATES.has(fold(text).replace(/[^a-z ]/g, '').trim())) return { sig: [], nums, numsOverflow: overflow }
  const hashes = new Set<number>()
  for (let i = 0; i + 3 <= words.length; i++) hashes.add(fnv1a32(`${words[i]} ${words[i + 1]} ${words[i + 2]}`))
  if (hashes.size < MIN_SHINGLES) return { sig: [], nums, numsOverflow: overflow }
  const sig = [...hashes].sort((a, b) => a - b).slice(0, SIG_K)
  return { sig, nums, numsOverflow: overflow }
}

/** What the sender puts in McDo's "what happened" and "how did it happen" answers, joined the same way on both sides. */
export const composeDescription = (what: string | null | undefined, how: string | null | undefined): string =>
  [what, how].map((t) => (t ?? '').trim()).filter((t) => t && fold(t) !== 'n/a').join(' ')

/**
 * Jaccard similarity estimated from two bottom-k sketches: the `k` smallest hashes of the UNION (not of either set), and the share of them
 * present in both. 0 when either sketch is empty.
 */
export function bottomKJaccard(a: readonly number[], b: readonly number[], k: number = SIG_K): number {
  if (a.length === 0 || b.length === 0) return 0
  let i = 0
  let j = 0
  let used = 0
  let both = 0
  while (used < k && (i < a.length || j < b.length)) {
    if (j >= b.length || (i < a.length && a[i]! < b[j]!)) i++
    else if (i >= a.length || b[j]! < a[i]!) j++
    else {
      both++
      i++
      j++
    }
    used++
  }
  return used === 0 ? 0 : both / used
}

/** True when two numeric token sets are identical (an empty side against a non-empty one differs: reject). */
export const sameNumbers = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i])

/** Minutes since midnight from "HH:MM" (24 h); null when unreadable. */
export function minutesOfHhmm(s: string | null | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(s ?? '')
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  return h <= 23 && mi <= 59 ? h * 60 + mi : null
}

/** Minutes since midnight from the form's "h:mm AM/PM" (`incidentPht().time`); null when unreadable. */
export function minutesOfClock12(s: string | null | undefined): number | null {
  const m = /^(\d{1,2}):(\d{2}) (AM|PM)$/.exec(s ?? '')
  if (!m) return null
  const h = to24(Number(m[1]), m[3].toLowerCase())
  return h === null ? null : h * 60 + Number(m[2])
}
