// app/dashboard/admin/human-resources/experience/tiers.ts
// Shared milestone-tier metadata — single source of truth for MilestoneCard,
// AwardsWorklistClient's tier filter/column, and the profile's Service awards
// card. Only MilestoneCard uses the `badge` colors; the worklist and the profile
// card show the tier as a neutral StatusChip.
// MilestoneCard additionally needs a `dot` class for its list-item marker
// (a different list layout) — it maps over this array to add that locally
// rather than duplicating the badge colors.
//
// Ordered DESCENDING (longest service first) — that's the order the tier
// filter chips and the milestone card's tier sections render in.
//
// Must cover every entry in MILESTONE_YEARS (lib/experience/constants.ts);
// tiers.test.ts fails if a milestone year has no tier here. Colors escalate
// with tenure (sky → emerald → amber → orange → rose → violet → indigo) so a
// longer-service badge reads as the more significant one at a glance.
// `certificate` marks the rungs that warrant a printed Certificate of Service
// Recognition. The 1-year rung is deliberately FALSE: it is a retention
// checkpoint, not a long-service honour, and it dominates the worklist by
// volume (330 of the 414 on-roster pending milestones at the time of writing),
// so issuing the same formal certificate for it as for 25 years devalues the
// document. The milestone is still tracked, still appears on the worklist and
// the guard's profile, and can still be Prepared/Awarded — only the printed
// certificate is withheld. Flipping the flag here is the whole change if that
// policy is ever revisited; nothing else keys on the rung number.
export const MILESTONE_TIERS: { years: number; label: string; badge: string; certificate: boolean }[] = [
  { years: 30, label: '30-year', badge: 'bg-indigo-100 text-indigo-800', certificate: true },
  { years: 25, label: '25-year', badge: 'bg-violet-100 text-violet-800', certificate: true },
  { years: 20, label: '20-year', badge: 'bg-rose-100 text-rose-800', certificate: true },
  { years: 15, label: '15-year', badge: 'bg-orange-100 text-orange-800', certificate: true },
  { years: 10, label: '10-year', badge: 'bg-amber-100 text-amber-800', certificate: true },
  { years: 5, label: '5-year', badge: 'bg-emerald-100 text-emerald-700', certificate: true },
  { years: 1, label: '1-year', badge: 'bg-sky-100 text-sky-700', certificate: false },
]

/** Whether a milestone rung warrants a printed certificate. Unknown rungs
 *  default to TRUE — a new ladder rung should print until someone decides
 *  otherwise, rather than silently withholding a certificate HR expects. */
export function tierAllowsCertificate(years: number): boolean {
  return MILESTONE_TIERS.find(t => t.years === years)?.certificate ?? true
}
