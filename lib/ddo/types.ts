// Shared Duty Detail Order render types. Used by the single-guard DDO (AO page 2)
// and the bulk per-detachment DDO so both render identical markup via <DdoPage>.

/** Firearm cells — values, or '—' when the post is unarmed (all Eagle Watch posts). */
export type DdoFirearm = { kind: string; makeCal: string; serial: string; validity: string }

/** One posted guard, frozen into the bulk record's snapshot in print order. */
export type DdoRosterEntry = {
  employeeId: string
  name: string         // full_name at generation time
  designation: string  // position || 'Guard'
  firearm: DdoFirearm
}

/** The four DDO signatories: President + Operations Manager (primary),
 *  Firearms Custodian + Admin Officer (additional). */
export type DdoSignatories = {
  presidentName: string;    presidentTitle: string;    presidentSignatureUrl: string
  opsManagerName: string;   opsManagerTitle: string;   opsManagerSignatureUrl: string
  custodianName: string;    custodianTitle: string;    custodianSignatureUrl: string
  adminOfficerName: string; adminOfficerTitle: string; adminOfficerSignatureUrl: string
}

/** Agency letterhead values frozen alongside the snapshot. The printed
 *  letterhead is the banner image; `agencyEmail` is appended below it. */
export type DdoHeader = { agencyAddress: string; agencyLicenseNo: string; agencyEmail: string }

/** The full as-filed render context frozen on a detachment_ddos row. */
export type DdoSnapshot = {
  roster: DdoRosterEntry[]
  signatories: DdoSignatories
  header: DdoHeader
}

/** Everything <DdoPage> needs to render ONE page. `place` + `shiftLabel` are
 *  page-level (same for every row); each row carries only name/designation/firearm. */
export type DdoPageData = {
  agencyEmail: string
  ddoNo: string
  dateLong: string
  durationLabel: string
  place: string
  shiftLabel: string
  signatories: DdoSignatories
  rows: { name: string; designation: string; firearm: DdoFirearm }[]
  /** Render-time visibility of the two additional signatories (Firearms
   *  Custodian / Admin Officer), from the `ddo_show_*_signature` app_settings.
   *  Absent → shown (default true); only an explicit `false` hides the block.
   *  The primary President + Operations Manager blocks are always rendered. */
  showCustodian?: boolean
  showAdminOfficer?: boolean
}
