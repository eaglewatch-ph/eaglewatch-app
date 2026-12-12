// "Notable changes this period" (spec §5). Two families: live rules L1–L7 always
// run; comparative rules C1–C2 only when a previous window is supplied. Max six,
// ordered by severity. Each insight carries the view it opens.
import { fmtInt, fmtDays, NBSP } from './format'
import { diffDaysPHT, phtDateOf } from '../datetime/pht'
import type { CiStatsNow } from './types'
import type { CiStatsForViewerShape } from './viewer-projection'
import type { CiCardId } from './basis'

export type InsightRule = 'L1' | 'L2' | 'L3' | 'L4' | 'L5' | 'L6' | 'L7' | 'C1' | 'C2'

/**
 * What the dashboard does with `view`: it splits on `|`, opens the card named by the
 * first half and applies the second as one drill step.
 *
 * So the first half MUST be a real `ChartCard` id. Typing it as a bare `string` let two
 * rules ship an id no card has: C2 emitted `'resolution'` (the *section* id — a
 * `TieredSection`, not a card) and L5 emitted `'stage'` (a legacy id no card renders,
 * kept alive only by that rule). Both opened the panel on a card `CI_CARD_BASIS` has no
 * entry for, so the drill took the silent `{ kind: 'cohort' }` default and the breadcrumb
 * printed the raw id; `'resolution'` additionally had no `cardList` branch at all, so the
 * drawer opened with no list under it. With L5 moved to `lag`, `stage` was dead and its
 * `cardList` branch and `CI_KEYS_BY_CARD` entry are gone.
 *
 * Keying off `CiCardId` makes that a compile error instead — the same mechanical half of
 * "no card may pick a basis silently" that `CI_CARD_BASIS` gives the registry.
 */
export type InsightView = CiCardId | `${CiCardId}|${string}`
export type Insight = { rule: InsightRule; text: string; tone: 'bad' | 'warn' | 'info'; view: InsightView }

const ORDER: InsightRule[] = ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'C1', 'L7', 'C2']

/**
 * Days elapsed between two instants, EXACT — no rounding, which is the whole point.
 *
 * `cctv.outstanding[].days_since` and `delivery.awaiting[].days` are both rounded on
 * their way out of ci_stats (`round(extract(epoch …) / 86400.0)` and the same to one
 * decimal), so they are DISPLAY values in exactly the sense `CiCase.age_days` is, and
 * re-deriving a threshold from one moves the boundary by up to half a unit. That is
 * Codex finding 9 — a 14.25-day case that rounds to 14 and fails `> 14` while the tile
 * beside it counts it — repeated on two more fields.
 *
 * The raw timestamp is on the same row, so this measures what SQL measured before it
 * rounded: `awaiting_past_target` is counted in ci_stats_now as
 * `extract(epoch from now() - resolved_at) / 86400.0 > v_email_days`, and this is that
 * expression. The anchor is the snapshot's own `generated_at` rather than an implicit
 * `Date.now()`, so a cached or replayed snapshot still answers its own question — the
 * same choice the L6 arm below makes.
 *
 * An unparseable timestamp yields NaN, and every comparison against NaN is false, so a
 * malformed row drops out of the cohort rather than being alerted on. Both columns are
 * `timestamptz` and the one that is nullable is branch-checked before it gets here.
 *
 * L6 counts PHT CALENDAR days instead, and deliberately: "two incidents in the last 30
 * days" is a question about incident DATES, and its sibling arm already counts that way
 * off `last_day`. These two rules ask about ELAPSED TIME against a service target, which
 * is the unit their own SQL uses. Different questions, different units, both exact.
 */
const elapsedDays = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86400000

export function notableChanges(cur: CiStatsForViewerShape, prev: CiStatsForViewerShape | null, now: CiStatsNow, opts: { isAdmin: boolean }): Insight[] {
  const out: Insight[] = []
  const k = cur.kpis
  const blue = cur.series_risk.filter((r) => r.risk === 'blue').reduce((a, r) => a + r.n, 0)
  if (blue > 0) out.push({ rule: 'L1', tone: 'bad', view: 'risk|risk=blue', text: `${fmtInt(blue)} Code Blue in the period` })
  // 🚨 L2 IS ADMIN-ONLY (D3, and Codex review 2026-09-11 finding 1). Delivery
  // data is internal: ci_delivery_status is SECURITY DEFINER so ci_stats()
  // returns real delivery values to EVERY viewer, and each consumer self-gates
  // — DeliveryStatus.tsx and DataQualityList.tsx do, this rule did not, so an SA
  // or supervisor read "N reports bounced or failed to send" in Notable changes.
  // `opts` is REQUIRED rather than defaulted so a new call site cannot inherit
  // the leak by omission; it is a compile error instead.
  // `delivery.status` is OPTIONAL on the projected shape — it is absent, not
  // zeroed, for a non-admin (lib/ci-stats/viewer-projection.ts), so the
  // `opts.isAdmin` arm and the data now agree by construction rather than by
  // this line remembering to ask.
  const bad = opts.isAdmin ? (cur.delivery.status?.bounced ?? 0) + (cur.delivery.status?.failed ?? 0) : 0
  if (bad > 0) out.push({ rule: 'L2', tone: 'bad', view: 'delivery', text: `${fmtInt(bad)} report${bad === 1 ? '' : 's'} bounced or failed to send` })
  if (k.open_past_30d > 0) out.push({ rule: 'L3', tone: 'bad', view: 'board', text: `${fmtInt(k.open_past_30d)} open case${k.open_past_30d === 1 ? '' : 's'} past 30 days · oldest ${fmtDays(k.oldest_open_days, 0)}${k.oldest_open_site ? ` at ${k.oldest_open_site}` : ''}` })
  // NOT `o.days_since > 7`: `days_since` is ROUNDED to whole days, so a request 7.4 days
  // old rounds to 7, fails `> 7` and reads as on time. `requested_at` is on the same row
  // and is exact. The "no request date" branch now reads that same field rather than a
  // second column that happens to be null for the same reason.
  const late = cur.cctv.outstanding.filter((o) => o.requested_at === null || elapsedDays(o.requested_at, now.generated_at) > 7)
  if (late.length > 0) {
    const unknown = late.filter((o) => o.requested_at === null).length
    out.push({ rule: 'L4', tone: 'warn', view: 'cctv|cctv=outstanding', text: `CCTV outstanding · ${fmtInt(late.length)} request${late.length === 1 ? '' : 's'} not yet given to police${unknown ? `, ${fmtInt(unknown)} with no request date` : ''}` })
  }
  // NOT `a.days > email_days`: `days` is ROUNDED to one decimal, so a report 2.04 days
  // out rounds to 2.0 and reads as on target. This is the expression ci_stats_now itself
  // uses for the `awaiting_past_target` tile, so the insight and the tile now agree by
  // construction instead of by rounding luck.
  const unsent = cur.delivery.awaiting.filter((a) => elapsedDays(a.resolved_at, now.generated_at) > cur.meta.targets.email_days)
  // `lag|bar=awaiting`, naming the SERIES. LagCard is the card that shows this number
  // ("Resolved, not yet emailed"), but the card as a whole drills on `emailed` — reports
  // that HAVE been sent — so a bare `lag` view opened a cohort in which not one of the
  // incidents this insight counts can appear. The `awaiting` bar is the live
  // resolved-not-yet-emailed stock, which is where the number comes from.
  //
  // The drill is a SUPERSET of the insight's own count: `unsent` is further narrowed to
  // those past the delivery target, and there is no "days waiting" filter to express that
  // with. Landing on every awaiting case, with the overdue ones inside it, is the closest
  // honest cohort — and unlike the old destination it contains them.
  if (unsent.length > 0) out.push({ rule: 'L5', tone: 'warn', view: 'lag|bar=awaiting', text: `${fmtInt(unsent.length)} resolved, report not sent · past the ${cur.meta.targets.email_days}-day delivery target` })
  const bySite = new Map<string, { site: string | null; n: number; open: number }>()
  // `age_days` is a DISPLAY value — ci_stats_now ROUNDS it to whole days, which is why
  // `CiCase` says never to re-derive a threshold from it and why `ageTone` takes
  // `past_target` as a required argument rather than deriving it. A case 30.4 days old
  // rounds to 30 and read as "in the last 30 days".
  //
  // `created_at` is on the same payload, so this counts PHT CALENDAR DAYS instead —
  // which is the unit the rule's own sibling arm below already uses on `last_day`, and
  // the unit the sentence "in 30 days" means. It is not sub-day exact and does not claim
  // to be; it is the same measure on both halves of one rule, which it was not before.
  // The anchor is the snapshot's OWN `generated_at` rather than an implicit "now", so a
  // cached or replayed snapshot still answers the question it was built to answer — the
  // same choice L4 and L5 make above, on the instant rather than the PHT day.
  const snapshotDay = phtDateOf(now.generated_at)
  for (const c of now.cases) if (c.detachment_id && diffDaysPHT(phtDateOf(c.created_at), snapshotDay) <= 30) { const e = bySite.get(c.detachment_id) ?? { site: c.site, n: 0, open: 0 }; e.n += 1; e.open += 1; bySite.set(c.detachment_id, e) }
  // L6 (spec §5): "a site with ≥ 2 incidents in the last 30 days". span_days
  // alone tests CLUSTERING (max-min incident day), not RECENCY — a site whose
  // two long-resolved incidents sit close together but far in the past would
  // otherwise fire. Anchor recency on cur.meta.to (the end of the viewed
  // period), not today, so the panel stays meaningful on a historical view;
  // for the default view (period ends today) this is the same as "the last
  // 30 days".
  for (const s of cur.repeat_sites) if (s.span_days <= 30 && diffDaysPHT(s.last_day, cur.meta.to) <= 30) { const e = bySite.get(s.detachment_id) ?? { site: s.site, n: 0, open: 0 }; e.n = Math.max(e.n, s.n); e.open = Math.max(e.open, s.open); bySite.set(s.detachment_id, e) }
  const repeat = [...bySite.entries()].filter(([, v]) => v.n >= 2).sort((a, b) => b[1].n - a[1].n)[0]
  if (repeat) out.push({ rule: 'L6', tone: 'warn', view: `sites|det=${repeat[0]}`, text: `${repeat[1].site ?? 'A site'} · ${fmtInt(repeat[1].n)} incidents in 30 days${repeat[1].open ? `, ${fmtInt(repeat[1].open)} still open` : ''}` })
  const slowSa = cur.by_sa.filter((s) => s.filed >= 3 && (s.lag_p50_h ?? 0) > 48).sort((a, b) => (b.lag_p50_h ?? 0) - (a.lag_p50_h ?? 0))[0]
  if (slowSa) out.push({ rule: 'L7', tone: 'info', view: `by_sa|sa=${slowSa.sa_id ?? ''}`, text: `Filing lag · ${slowSa.name ?? 'SA'} median ${Math.round(slowSa.lag_p50_h ?? 0)}${NBSP}h vs 24${NBSP}h target` })
  if (prev) {
    const prevBy = new Map(prev.type_totals.map((t) => [t.type, t.n]))
    const spike = cur.type_totals.filter((t) => (prevBy.get(t.type) ?? 0) >= 3 && t.n >= 2 * (prevBy.get(t.type) ?? 0)).sort((a, b) => b.n - a.n)[0]
    if (spike) out.push({ rule: 'C1', tone: 'warn', view: `types|type=${encodeURIComponent(spike.type)}`, text: `${spike.type} · ${fmtInt(spike.n)} vs ${fmtInt(prevBy.get(spike.type) ?? 0)} in the previous period` })
    if (prev.kpis.resolved_n >= 5 && k.resolved_n >= 5 && prev.kpis.ttr_p50_d && k.ttr_p50_d && k.ttr_p50_d >= 1.5 * prev.kpis.ttr_p50_d) {
      // `ttr`, not the section id `resolution`: TtrHistogram's own hint line is this
      // median, and its `{ kind: 'work', basis: 'resolved' }` entry is the cohort the
      // comparison was computed over.
      out.push({ rule: 'C2', tone: 'info', view: 'ttr', text: `Slower resolution · median ${fmtDays(k.ttr_p50_d)} vs ${fmtDays(prev.kpis.ttr_p50_d)} before` })
    }
  }
  return out.sort((a, b) => ORDER.indexOf(a.rule) - ORDER.indexOf(b.rule)).slice(0, 6)
}
