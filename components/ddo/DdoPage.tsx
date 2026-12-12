import {
  DDO_REFERENCE, DDO_PURPOSE, DDO_SPECIFIC_INSTRUCTIONS, DDO_REMARKS_QUOTE, DDO_CLOSING,
} from '@/lib/ddo/constants'
import type { DdoPageData, DdoSignatories } from '@/lib/ddo/types'
import {
  DDO_SIGNATORY_FIELD_SLOTS, lookupSignatureImage, type DdoSignatoryField, type SignatureImages,
} from '@/lib/signatures/slots'

/** One signatory column (signature image over printed name + title).
 *  `signatureSrc` is the data URL the SERVER resolved from the private bucket
 *  (null → blank line). `large` renders a slightly bigger signature (used for the
 *  Operations Manager, whose signature scans thin/small). */
function Sign({ name, title, signatureSrc, large = false }: { name: string; title: string; signatureSrc: string | null; large?: boolean }) {
  return (
    <div className="ddo-sign">
      <div className="sig-img-wrap">
        {signatureSrc && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={signatureSrc} alt="" className={`sig-img${large ? ' sig-img-lg' : ''}`} />
        )}
      </div>
      <div className="name">{name}</div>
      <div className="sub">{title}</div>
      <div className="sopn">(Signature Over Printed Name)</div>
    </div>
  )
}

/**
 * Renders ONE full DDO page: banner letterhead + email, the No./Date row,
 * sections 1–6, the 9-column personnel table over `data.rows` (leftmost serial
 * "No." column), the four signatories, and a "Page X of Y" footer. Styling comes
 * from the parent's `<style>` (DDO_CSS). `first` (bulk page 1) suppresses the
 * `.ddo` page-break. `startNumber` is the serial number of this page's first row
 * (continuous across bulk pages); `pageNumber`/`pageCount` drive the footer.
 * Defaults (1/1/1) make the single-guard AO page-2 read "No. 1" / "Page 1 of 1".
 * `signatureImages` holds the signature data URLs the server resolved
 * (resolveSignatureMap) — the browser cannot read the private bucket.
 */
export default function DdoPage({
  data, signatureImages, first = false, voidLabel = null, startNumber = 1, pageNumber = 1, pageCount = 1,
}: {
  data: DdoPageData
  /** Resolved signature data URLs, keyed `slot|ref` (lib/signatures/slots.ts). */
  signatureImages: SignatureImages
  first?: boolean
  /** Watermark word ('CANCELLED' / 'WITHDRAWN' / 'VOIDED') stamped on a void
   *  order's page; null for an active order. Styled by `.void-stamp`. */
  voidLabel?: string | null
  /** Serial number of this page's first roster row (continuous across pages). */
  startNumber?: number
  pageNumber?: number
  pageCount?: number
}) {
  const s: DdoSignatories = data.signatories
  const sig = (ref: string, field: DdoSignatoryField) =>
    lookupSignatureImage(signatureImages, DDO_SIGNATORY_FIELD_SLOTS[field], ref)
  return (
    <div className="ddo" style={first ? { pageBreakBefore: 'auto' } : undefined}>
      {voidLabel && <div className="void-stamp">{voidLabel}</div>}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src="/ddo/banner.png" alt="EAGLEWATCH SECURITY SERVICES" className="ddo-banner" />
      {data.agencyEmail && <div className="ddo-email">Email: {data.agencyEmail}</div>}

      <div className="ddo-title">DUTY DETAIL ORDER</div>
      <div className="ddo-norow">
        <div className="ddo-no-left"><span className="lbl">Duty Order No.</span> {data.ddoNo}</div>
        <div className="ddo-date-right"><span className="lbl">Date:</span> {data.dateLong}</div>
      </div>

      <div className="ddo-sec"><span className="lbl">1. Reference:</span> {DDO_REFERENCE}</div>
      <div className="ddo-sec"><span className="lbl">2. Purpose of Detail:</span> {DDO_PURPOSE}</div>
      <div className="ddo-sec"><span className="lbl">3. Duration / Inclusive Dates of Detail:</span> {data.durationLabel}.</div>
      <div className="ddo-sec">
        <span className="lbl">4.</span> The following security personnel is/are hereby assigned to render post
        security service duties in place/s indicated and are hereby issued agency/company/government owned firearms:
      </div>

      <table>
        <thead>
          <tr>
            <th rowSpan={2}>No.</th>
            <th rowSpan={2}>Guard&rsquo;s Name</th>
            <th rowSpan={2}>Designation</th>
            <th rowSpan={2}>Place of Guard&rsquo;s Duty</th>
            <th rowSpan={2}>Time of Shift</th>
            <th colSpan={4}>Firearms Information</th>
          </tr>
          <tr>
            <th>Kind</th><th>Make/Cal</th><th>FAs Serial #</th><th>FAs Lic. Validity</th>
          </tr>
        </thead>
        <tbody>
          {data.rows.length === 0 && (
            <tr><td colSpan={9} style={{ fontStyle: 'italic', color: '#666' }}>No posted personnel.</td></tr>
          )}
          {data.rows.map((row, i) => (
            <tr key={i}>
              <td>{startNumber + i}</td>
              <td style={{ textAlign: 'left' }}>{row.name}</td>
              <td>{row.designation}</td>
              <td>{data.place.toUpperCase()}</td>
              <td>{data.shiftLabel}</td>
              <td>{row.firearm.kind}</td>
              <td>{row.firearm.makeCal}</td>
              <td>{row.firearm.serial}</td>
              <td>{row.firearm.validity}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="instr">
        <span className="lbl">5. Specific Instructions:</span>
        {DDO_SPECIFIC_INSTRUCTIONS.map((line, i) => <div key={i}>{line}</div>)}
        <div className="remark-quote">&ldquo;{DDO_REMARKS_QUOTE}&rdquo;</div>
      </div>

      <div className="ddo-sec"><span className="lbl">6.</span> {DDO_CLOSING}</div>

      <div className="ddo-sign-row">
        <Sign name={s.presidentName} title={s.presidentTitle} signatureSrc={sig(s.presidentSignatureUrl, 'presidentSignatureUrl')} />
        <Sign name={s.opsManagerName} title={s.opsManagerTitle} signatureSrc={sig(s.opsManagerSignatureUrl, 'opsManagerSignatureUrl')} large />
        {data.showCustodian !== false && (
          <Sign name={s.custodianName} title={s.custodianTitle} signatureSrc={sig(s.custodianSignatureUrl, 'custodianSignatureUrl')} />
        )}
        {data.showAdminOfficer !== false && (
          <Sign name={s.adminOfficerName} title={s.adminOfficerTitle} signatureSrc={sig(s.adminOfficerSignatureUrl, 'adminOfficerSignatureUrl')} />
        )}
      </div>

      <div className="ddo-pagefoot">Page {pageNumber} of {pageCount}</div>
    </div>
  )
}
