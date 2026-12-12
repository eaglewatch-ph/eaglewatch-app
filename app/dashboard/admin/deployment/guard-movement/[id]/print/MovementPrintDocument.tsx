import Image from 'next/image'
import DdoPage from '@/components/ddo/DdoPage'
import { lookupSignatureImage, type SignatureImages } from '@/lib/signatures/slots'

export type PrintReport = {
  id:          string
  title:       string
  control_no:  string
  report_date: string
  report_time: string
  shift:       string
  remarks:     string
  created_at:  string
}
export type PrintPerson = { full_name: string; position: string; signature_url?: string | null }
export type PrintGuard = { full_name: string; guard_code: string; previous_guard_codes?: string[]; position: string }
export type PrintDetachment = { name: string; address_1: string; address_2: string; phone: string }
export type PrintDdo = {
  ddoNo: string; dateLong: string; durationLabel: string
  guardName: string; designation: string; place: string; shiftLabel: string
  firearm: { kind: string; makeCal: string; serial: string; validity: string }
  presidentName: string; presidentTitle: string; presidentSignatureUrl: string
  opsManagerName: string; opsManagerTitle: string; opsManagerSignatureUrl: string
  custodianName: string; custodianTitle: string; custodianSignatureUrl: string
  adminOfficerName: string; adminOfficerTitle: string; adminOfficerSignatureUrl: string
  showCustodian: boolean; showAdminOfficer: boolean
  agencyAddress: string; agencyLicenseNo: string; agencyEmail: string
}

function fmtLongDate(iso: string) {
  // iso = YYYY-MM-DD
  if (!iso) return ''
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
  })
}

function fmtShortDate(iso: string) {
  if (!iso) return ''
  return new Date(iso + 'T12:00:00Z').toLocaleDateString('en-PH', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
  })
}

function fmtMilitaryTime(hhmm: string) {
  // hhmm = "HH:MM"
  if (!hhmm) return ''
  const [h, m] = hhmm.split(':')
  return `${h}${m}H`
}

function lastName(full: string) {
  // "Vovomi, Puputi John V." → "Fernandez"
  if (!full) return ''
  if (full.includes(',')) return full.split(',')[0].trim()
  const parts = full.trim().split(' ')
  return parts[parts.length - 1]
}

function buildAddress(d: PrintDetachment) {
  return [d.address_1, d.address_2].filter(Boolean).join(', ')
}

/** Everything one printed order needs, as plain data (it crosses the server -> client boundary). An INDEPENDENT
 *  interface on purpose: PrintView and BatchPrintView both take it, so deriving it from either would be circular. */
export interface PrintDocProps {
  report: PrintReport
  guard: PrintGuard
  detachment: PrintDetachment
  client: { name: string }
  guardSupervisor: { full_name: string; phone: string }
  sic: PrintPerson
  preparedBy: PrintPerson
  approvedBy: PrintPerson
  soundoffPhone: string
  footerText: string
  ddo: PrintDdo | null
  /** Watermark word ('CANCELLED' / 'WITHDRAWN') when the order is void, else
   *  null. A void order stays viewable for records but every page is stamped so
   *  it can't be mistaken for an active order. */
  voidLabel?: string | null
}

/** What the passive document renders: the order's own data plus the signature data URLs the SERVER resolved from the
 *  private signatures bucket (the browser cannot read it). One map serves a whole batch, so an image is sent once. */
export type PrintDocRenderProps = PrintDocProps & { signatureImages: SignatureImages }

/**
 * ONE printed order: both copies ("Copy for Client" / "Copy for Supervisor"), the optional DDO page and the VOID
 * watermark. PASSIVE: no print root, no stylesheet and no print call, so a controller can render one of these
 * (the single-AO page) or N of them under one root (the print-batch route). Styling comes from PRINT_CSS.
 */
export function MovementPrintDocument({
  report, guard, detachment, client, guardSupervisor, sic, preparedBy, approvedBy, soundoffPhone, footerText, ddo, voidLabel,
  signatureImages,
}: PrintDocRenderProps) {
  const preparedSig = lookupSignatureImage(signatureImages, 'ao-preparer', preparedBy.signature_url)
  const approvedSig = lookupSignatureImage(signatureImages, 'ao-approver', approvedBy.signature_url)
  const reminderLine = soundoffPhone
    ? `Upon arrival in detachment, sound off by texting ${soundoffPhone}. This is required.`
    : 'Upon arrival in detachment, sound off by texting the agency. This is required.'
  const sampleMessage = `Sample message: "SG ${lastName(guard.full_name)} arrived at ${detachment.name} at ${fmtMilitaryTime(report.report_time)}."`
  const address = buildAddress(detachment)

  const copyLabels = ['Copy for Client', 'Copy for Supervisor']

  return (
    <>
      {copyLabels.map((label) => (
        <div key={label} className="copy">
          {voidLabel && <div className="void-stamp">{voidLabel}</div>}
          <div className="hdr">
            <div className="hdr-left">
              <Image src="/logo.png" alt="Eaglewatch" width={44} height={44} className="rounded-full" />
              <div>
                <div className="hdr-brand">EAGLEWATCH</div>
                <div className="hdr-brand-sub">SECURITY SERVICES</div>
              </div>
            </div>
            <div className="copy-label">{label}</div>
          </div>

          <div className="title">{report.title.toUpperCase()}</div>
          <div className="ctl-line">Control No. {report.control_no || '—'}</div>

          <div className="meta">
            <div className="lbl">Name:</div>
            <div>{guard.full_name}</div>
            <div className="lbl">Guard Code:</div>
            <div>
              {guard.guard_code}
              {guard.previous_guard_codes && guard.previous_guard_codes.length > 0 && (
                <span style={{ marginLeft: 6, fontSize: 9, color: '#555' }}>
                  (prev: {guard.previous_guard_codes.join(', ')})
                </span>
              )}
            </div>

            <div className="lbl">Client:</div>
            <div>{client.name}</div>
            <div className="lbl">Date Issued:</div>
            <div>{fmtShortDate(report.report_date)}</div>

            <div className="lbl">Detachment:</div>
            <div>{detachment.name}</div>
            <div />
            <div />

            <div className="lbl">Address:</div>
            <div style={{ gridColumn: 'span 3' }}>{address || '—'}</div>
          </div>

          <div className="rpt-sup">
            Report to Guard Supervisor: {guardSupervisor.full_name || '—'}
            {guardSupervisor.phone ? ` (${guardSupervisor.phone})` : ''}
            {' · Detachment Service Phone: '}{detachment.phone || '—'}
          </div>

          <div className="report-hdr">Report On</div>
          <div className="rpt-on">
            <div className="cell"><span className="lbl">Date:</span> {fmtLongDate(report.report_date)}</div>
            <div className="cell"><span className="lbl">Time:</span> {fmtMilitaryTime(report.report_time)}</div>
          </div>

          <div className="sig-row">
            <div className="sig">
              <div className="lbl-top">Prepared By:</div>
              <div className={`sig-img-wrap${preparedSig ? '' : ' empty'}`}>
                {preparedSig && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={preparedSig} alt="" className="sig-img" />
                )}
              </div>
              <div className="name">{preparedBy.full_name || '—'}</div>
              <div className="sub">{preparedBy.position || 'Deployment Officer'}</div>
            </div>
            <div className="sig">
              <div className="lbl-top">Approved By:</div>
              <div className={`sig-img-wrap${approvedSig ? '' : ' empty'}`}>
                {approvedSig && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={approvedSig} alt="" className="sig-img" />
                )}
              </div>
              <div className="name">{approvedBy.full_name || '—'}</div>
              <div className="sub">{approvedBy.position || 'Deployment Manager'}</div>
            </div>
            <div className="sig">
              <div className="lbl-top">Received By:</div>
              <div className="sig-img-wrap empty"></div>
              <div className="name">&nbsp;</div>
              <div className="sub">Client Representative</div>
            </div>
          </div>

          <div className="reminder">
            <div className="title">IMPORTANT REMINDER</div>
            <div>{reminderLine}</div>
            <div className="sample">{sampleMessage}</div>
          </div>

          {footerText && (
            <div className="footer">
              <div className="footer-title">For other concerns please contact the following:</div>
              {footerText}
            </div>
          )}
        </div>
      ))}

      {ddo && (
        <DdoPage
          voidLabel={voidLabel}
          signatureImages={signatureImages}
          data={{
            agencyEmail: ddo.agencyEmail,
            ddoNo: ddo.ddoNo,
            dateLong: ddo.dateLong,
            durationLabel: ddo.durationLabel,
            place: ddo.place,
            shiftLabel: ddo.shiftLabel,
            signatories: {
              presidentName: ddo.presidentName,
              presidentTitle: ddo.presidentTitle,
              presidentSignatureUrl: ddo.presidentSignatureUrl,
              opsManagerName: ddo.opsManagerName,
              opsManagerTitle: ddo.opsManagerTitle,
              opsManagerSignatureUrl: ddo.opsManagerSignatureUrl,
              custodianName: ddo.custodianName,
              custodianTitle: ddo.custodianTitle,
              custodianSignatureUrl: ddo.custodianSignatureUrl,
              adminOfficerName: ddo.adminOfficerName,
              adminOfficerTitle: ddo.adminOfficerTitle,
              adminOfficerSignatureUrl: ddo.adminOfficerSignatureUrl,
            },
            rows: [{ name: ddo.guardName, designation: ddo.designation, firearm: ddo.firearm }],
            showCustodian: ddo.showCustodian,
            showAdminOfficer: ddo.showAdminOfficer,
          }}
        />
      )}
    </>
  )
}
