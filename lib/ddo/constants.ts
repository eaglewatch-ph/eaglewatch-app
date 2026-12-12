// Fixed Duty Detail Order text + signatory / agency defaults. The signatory and
// agency values are FALLBACKS — App Settings (ddo_* keys) override them.

export const DDO_REFERENCE =
  'a. DOLE Department Order No. 150-16; b. Republic Act No. 10591, as amended, ' +
  '"Comprehensive Firearms and Ammunitions Regulations Act"; and c. Rule 39 ' +
  'Sections 154-156 of Republic Act No. 11917, "Strengthening the Private ' +
  'Security Industry Services Act".'

export const DDO_PURPOSE = 'Post Security Service Duties.'

export const DDO_SPECIFIC_INSTRUCTIONS: string[] = [
  'a. Shall be issued by the Private Security Agency (PSA), Company Guard Force (CGF), and Government Security Force (GSF) Managers and/or the Security Officers to their posted security personnel while carrying/bearing of firearms;',
  'b. Shall serve as authority to bear the issued firearms while in the actual performance of guard duties in respective specific guard posts/establishment/compound of the principal/client, and prescribed uniform;',
  'c. Shall serve as the authority to bear and transport the firearms outside of the respective guard posts and official registered residence of the firearms for routine rotation, repair, new posting, recall of the firearms, and escorting large amount of cash or valuables outside its specified post, within 24 hours only. If it is beyond 24 hours, a permit to transport is required to be issued by FEO;',
  'd. Shall be valid for thirty (30) days, renewable until termination of the security service contract with the principal/client.',
  'e. The issued firearms shall be licensed and a copy of this DDO shall be in the actual possession of the posted security personnel. Electronic copy of this DDO may be presented in lieu of the original during any inspections, provided that the original copy is presented when required by an authorized PNP personnel; and',
  'f. Remarks:',
]

export const DDO_REMARKS_QUOTE =
  'THIS IS NOT AN AUTHORITY TO BEAR FIREARM OUTSIDE THE PREMISES OF THE SPECIFIED ' +
  'POSTS/ESTABLISHMENT OF THE PRINCIPAL NOR SHALL THE FIREARM DESCRIBED HEREIN ' +
  'LEAVE THE POSTS/STATIONS OF THE PRINCIPAL.'

export const DDO_CLOSING = 'For your strict compliance.'

// Signatory / agency fallbacks (App Settings override). Four signatories:
// President + Operations Manager (primary), Firearms Custodian + Admin Officer
// (additional). Names and signatures live ONLY in App Settings (ddo_* keys): the
// name defaults are blank and so are the signature refs (a blank prints a blank
// line). Signature images live in the private `signatures` storage bucket and are
// resolved server-side by lib/signatures — nothing person-specific is bundled.
export const DDO_DEFAULTS = {
  presidentName: '',
  presidentTitle: 'President',
  presidentSignatureUrl: '',
  opsManagerName: '',
  opsManagerTitle: 'Operations Manager',
  opsManagerSignatureUrl: '',
  custodianName: '',
  custodianTitle: 'Authorized Bonded Firearms Custodian',
  adminOfficerName: '',
  adminOfficerTitle: 'Admin Officer',
  agencyEmail: 'eaglewatch9002@eaglewatch.ph',
} as const

/** The app_settings keys the DDO reads at generation/print time (then freezes
 *  into the bulk record's snapshot). 15 keys: 4 signatories × 3 + 3 header. */
export const DDO_SETTING_KEYS = [
  'ddo_president_name', 'ddo_president_title', 'ddo_president_signature_url',
  'ddo_ops_manager_name', 'ddo_ops_manager_title', 'ddo_ops_manager_signature_url',
  'ddo_custodian_name', 'ddo_custodian_title', 'ddo_custodian_signature_url',
  'ddo_admin_officer_name', 'ddo_admin_officer_title', 'ddo_admin_officer_signature_url',
  'ddo_header_address', 'ddo_header_license_no', 'ddo_header_email',
] as const
