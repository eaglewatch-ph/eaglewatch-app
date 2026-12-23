// app/dashboard/admin/human-resources/experience/tiers.ts
// Shared milestone-tier metadata — single source of truth for MilestoneCard,
// AwardsWorklistClient's tier filter/column, and the profile's Service awards
// card. All three show the tier as a neutral StatusChip.
//
// Ordered DESCENDING (longest service first) — that's the order the tier
// filter chips and the milestone card's tier sections render in.
//
// Must cover every entry in MILESTONE_YEARS (lib/experience/constants.ts);
// tiers.test.ts fails if a milestone year has no tier here.
// `certificate` marks the rungs that warrant a printed Certificate of Service
// Recognition. The 1-year rung is deliberately FALSE: it is a retention
// checkpoint, not a long-service honour, and it dominates the worklist by
// volume (330 of the 414 on-roster pending milestones at the time of writing),
// so issuing the same formal certificate for it as for 25 years devalues the
// document. The milestone is still tracked, still appears on the worklist and
// the guard's profile, and can still be Prepared/Awarded — only the printed
// certificate is withheld. Flipping the flag here is the whole change if that
// policy is ever revisited; nothing else keys on the rung number.
export const MILESTONE_TIERS: { years: number; label: string; certificate: boolean }[] = [
  { years: 30, label: '30-year', certificate: true },
  { years: 25, label: '25-year', certificate: true },
  { years: 20, label: '20-year', certificate: true },
  { years: 15, label: '15-year', certificate: true },
  { years: 10, label: '10-year', certificate: true },
  { years: 5, label: '5-year', certificate: true },
  { years: 1, label: '1-year', certificate: false },
]

/** Whether a milestone rung warrants a printed certificate. Unknown rungs
 *  default to TRUE — a new ladder rung should print until someone decides
 *  otherwise, rather than silently withholding a certificate HR expects. */
export function tierAllowsCertificate(years: number): boolean {
  return MILESTONE_TIERS.find(t => t.years === years)?.certificate ?? true
}
