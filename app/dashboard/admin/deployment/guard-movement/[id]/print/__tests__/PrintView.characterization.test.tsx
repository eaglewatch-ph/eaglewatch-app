// @vitest-environment jsdom
// Characterization of the single-AO print controller: pins today's output so the split into a passive
// MovementPrintDocument + this controller (spec §5.7) cannot change what one AO prints.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'

const h = vi.hoisted(() => ({ view: null as string | null }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(h.view ? `view=${h.view}` : ''),
}))
vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element
  default: (p: { src: string; alt: string; width: number; height: number; className?: string }) =>
    <img src={p.src} alt={p.alt} width={p.width} height={p.height} className={p.className} />,
}))

import PrintView from '../PrintView'
import { printProps } from './print-fixture'

// one tag per line so the inline snapshot stays reviewable
const pretty = (html: string) => html.replace(/></g, '>\n<')

// jsdom never loads images, so `complete` is stubbed: false = still loading. The auto-print waits for them (useAutoPrint),
// not for a fixed timer — the full contract is in __tests__/lib/print/auto-print-views.test.tsx.
Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => false })

beforeEach(() => {
  h.view = null
  vi.useFakeTimers()
  window.print = vi.fn()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('PrintView (single AO) — characterization', () => {
  it('renders both copies, the DDO page and the VOID stamp under ONE print root, and prints once after the images load', () => {
    const { container } = render(<PrintView {...printProps()} signatureImages={{}} />)
    expect(container.querySelectorAll('.print-root')).toHaveLength(1)
    expect(container.querySelectorAll('.copy')).toHaveLength(2)
    expect(container.querySelectorAll('.ddo')).toHaveLength(1)
    expect(container.querySelectorAll('.void-stamp')).toHaveLength(3)

    vi.advanceTimersByTime(1000)
    expect(window.print).not.toHaveBeenCalled() // images still loading
    container.querySelectorAll('img').forEach((img) => fireEvent.load(img))
    expect(window.print).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(5000)
    expect(window.print).toHaveBeenCalledTimes(1)
  })

  it('output (minus the toolbar) is pinned', () => {
    const { container } = render(<PrintView {...printProps()} signatureImages={{}} />)
    container.querySelector('.toolbar')?.remove()
    expect(pretty(container.innerHTML)).toMatchInlineSnapshot(`
      "<div class="print-root">
      <style>
              @page { size: A4 portrait; margin: 10mm; }
              html, body { background: white; }
              @media print {
                /* Isolation from the app chrome is the shared .print-root rule in
                   app/globals.css; this is the order's own print geometry. */
                .print-root {
                  max-width: 100% !important;
                  margin: 0 !important; padding: 0 !important;
                }
                .print-root .toolbar { display: none !important; }
              }
              .print-root { font-family: Arial, Helvetica, sans-serif; color: black; }
              /* VOID watermark — a void (cancelled/withdrawn) order stays viewable for
                 records but every copy + the DDO page is stamped so it can never be
                 mistaken for an active order. print-color-adjust:exact forces the red
                 tint to actually print (browsers strip colour from print by default). */
              .print-root .copy, .print-root .ddo { position: relative; }
              .print-root .void-stamp {
                position: absolute; top: 50%; left: 50%;
                transform: translate(-50%, -50%) rotate(-26deg);
                font-size: 60px; font-weight: 900; letter-spacing: .12em;
                color: rgba(220, 38, 38, 0.16);
                border: 4px solid rgba(220, 38, 38, 0.20);
                border-radius: 10px; padding: 6px 26px;
                white-space: nowrap; pointer-events: none; z-index: 10;
                -webkit-print-color-adjust: exact; print-color-adjust: exact;
              }
              .print-root .copy { padding: 6mm 4mm; border-bottom: 1px dashed #999; }
              .print-root .copy:last-child { border-bottom: none; }
              .print-root .copy:has(+ .ddo) { border-bottom: none; }
              .print-root .hdr { display: flex; align-items: center; justify-content: space-between; }
              .print-root .hdr-left { display: flex; align-items: center; gap: 8px; }
              .print-root .hdr-brand { font-size: 11px; font-weight: bold; }
              .print-root .hdr-brand-sub { font-size: 9px; color: #333; }
              .print-root .title { text-align: center; font-size: 16px; font-weight: bold; letter-spacing: .08em; margin-top: 4px; }
              .print-root .copy-label { text-align: right; font-size: 10px; color: #333; font-style: italic; }
              .print-root .ctl-line { text-align: right; font-size: 10px; margin-top: -2px; }
              .print-root .meta { display: grid; grid-template-columns: auto 1fr auto 1fr; gap: 2px 12px; font-size: 10px; margin-top: 6px; }
              .print-root .meta .lbl { font-weight: bold; color: #111; }
              .print-root .rpt-sup { border-top: 1px solid #111; border-bottom: 1px solid #111; padding: 3px 0; margin-top: 6px; text-align: center; font-size: 10px; }
              .print-root .rpt-on { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; border-bottom: 1px solid #111; padding: 3px 0; font-size: 10px; }
              .print-root .rpt-on .cell { display: flex; gap: 6px; }
              .print-root .rpt-on .cell .lbl { font-weight: bold; }
              .print-root .report-hdr { text-align: center; font-size: 10px; font-weight: bold; padding: 3px 0; border-bottom: 1px solid #111; }
              .print-root .sig-row { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 20px; margin-top: 18px; }
              .print-root .sig { text-align: center; font-size: 10px; }
              .print-root .sig .name { font-weight: bold; border-top: 1px solid #111; padding-top: 2px; }
              .print-root .sig .sub { font-size: 9px; color: #333; }
              .print-root .sig .lbl-top { font-size: 10px; margin-bottom: 4px; }
              .print-root .sig .sig-img-wrap { height: 36px; display: flex; align-items: flex-end; justify-content: center; margin-bottom: 2px; }
              .print-root .sig .sig-img-wrap.empty { height: 36px; }
              .print-root .sig .sig-img { max-height: 36px; max-width: 140px; }
              .print-root .reminder { margin-top: 10px; font-size: 9px; border-top: 1px dashed #999; padding-top: 4px; }
              .print-root .reminder .title { font-size: 10px; font-weight: bold; text-align: left; letter-spacing: 0; }
              .print-root .reminder .sample { font-style: italic; color: #222; }
              .print-root .footer { margin-top: 6px; font-size: 8.5px; color: #333; white-space: pre-wrap; }
              .print-root .footer-title { font-weight: bold; font-size: 9px; color: #111; }
              
        .print-root .ddo { page-break-before: always; padding: 6mm 4mm; font-size: 10px; }
        .print-root .ddo .ddo-banner { width: 100%; height: auto; display: block; }
        .print-root .ddo .ddo-email { text-align: center; font-size: 9px; color: #333; margin-top: 1px; margin-bottom: 2px; }
        .print-root .ddo .ddo-title { text-align: center; font-size: 14px; font-weight: bold; letter-spacing: .04em; margin-top: 6px; }
        .print-root .ddo .ddo-norow { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-top: 6px; font-size: 11px; }
        .print-root .ddo .ddo-norow > div { font-weight: bold; }
        .print-root .ddo .ddo-norow .lbl { font-weight: bold; }
        .print-root .ddo .ddo-sec { margin-top: 6px; }
        .print-root .ddo .ddo-sec .lbl { font-weight: bold; }
        .print-root .ddo table { width: 100%; border-collapse: collapse; margin-top: 6px; font-size: 9px; }
        .print-root .ddo th, .print-root .ddo td { border: 1px solid #111; padding: 3px 4px; text-align: center; }
        .print-root .ddo .instr { margin-top: 8px; font-size: 9px; }
        .print-root .ddo .instr > div { margin-top: 3px; }
        .print-root .ddo .remark-quote { margin-top: 8px; font-size: 9px; font-weight: bold; text-align: center; }
        .print-root .ddo .ddo-sign-row { display: grid; grid-template-columns: 1fr 1fr; gap: 22px 28px; margin-top: 22px; }
        .print-root .ddo .ddo-sign { text-align: center; }
        .print-root .ddo .ddo-sign .sig-img-wrap { height: 36px; display: flex; align-items: flex-end; justify-content: center; }
        .print-root .ddo .ddo-sign .sig-img { max-height: 36px; max-width: 160px; }
        /* Operations Manager's signature scans small — render a bit larger; bottom-aligned so the baseline still sits on the name line. */
        .print-root .ddo .ddo-sign .sig-img.sig-img-lg { max-height: 44px; max-width: 175px; }
        .print-root .ddo .ddo-sign .name { font-weight: bold; border-top: 1px solid #111; padding-top: 2px; margin-top: 2px; }
        .print-root .ddo .ddo-sign .sub { font-size: 9px; color: #333; }
        .print-root .ddo .ddo-sign .sopn { font-size: 8px; color: #555; }
        .print-root .ddo .ddo-pagefoot { margin-top: 12px; text-align: right; font-size: 9px; color: #444; }
        @media screen { .print-root .ddo { background: white; border: 1px solid #ddd; border-radius: 4px; margin-bottom: 16px; } }

              @media screen { .print-root { max-width: 820px; margin: 0 auto; padding: 20px; background: #f6f6f6; } .print-root .toolbar { margin-bottom: 12px; } .print-root .copy { background: white; border: 1px solid #ddd; border-radius: 4px; margin-bottom: 16px; } }
            </style>
      <div class="copy">
      <div class="void-stamp">CANCELLED</div>
      <div class="hdr">
      <div class="hdr-left">
      <img alt="Eaglewatch" width="44" height="44" class="rounded-full" src="/logo.png">
      <div>
      <div class="hdr-brand">EAGLEWATCH</div>
      <div class="hdr-brand-sub">SECURITY SERVICES</div>
      </div>
      </div>
      <div class="copy-label">Copy for Client</div>
      </div>
      <div class="title">ASSIGNMENT ORDER</div>
      <div class="ctl-line">Control No. AO-2026-0001</div>
      <div class="meta">
      <div class="lbl">Name:</div>
      <div>Dela Cruz, Juan</div>
      <div class="lbl">Guard Code:</div>
      <div>G-100<span style="margin-left: 6px; font-size: 9px; color: rgb(85, 85, 85);">(prev: G-050)</span>
      </div>
      <div class="lbl">Client:</div>
      <div>Client Co</div>
      <div class="lbl">Date Issued:</div>
      <div>October 9, 2026</div>
      <div class="lbl">Detachment:</div>
      <div>Store One</div>
      <div>
      </div>
      <div>
      </div>
      <div class="lbl">Address:</div>
      <div style="grid-column: span 3;">1 Main St, Makati</div>
      </div>
      <div class="rpt-sup">Report to Guard Supervisor: Sup Visor (0999) · Detachment Service Phone: 0917</div>
      <div class="report-hdr">Report On</div>
      <div class="rpt-on">
      <div class="cell">
      <span class="lbl">Date:</span> Friday, October 9, 2026</div>
      <div class="cell">
      <span class="lbl">Time:</span> 0600undefinedH</div>
      </div>
      <div class="sig-row">
      <div class="sig">
      <div class="lbl-top">Prepared By:</div>
      <div class="sig-img-wrap empty">
      </div>
      <div class="name">Prep Are</div>
      <div class="sub">Deployment Officer</div>
      </div>
      <div class="sig">
      <div class="lbl-top">Approved By:</div>
      <div class="sig-img-wrap empty">
      </div>
      <div class="name">App Rove</div>
      <div class="sub">Deployment Manager</div>
      </div>
      <div class="sig">
      <div class="lbl-top">Received By:</div>
      <div class="sig-img-wrap empty">
      </div>
      <div class="name">&nbsp;</div>
      <div class="sub">Client Representative</div>
      </div>
      </div>
      <div class="reminder">
      <div class="title">IMPORTANT REMINDER</div>
      <div>Upon arrival in detachment, sound off by texting 0917-000-0000. This is required.</div>
      <div class="sample">Sample message: "SG Dela Cruz arrived at Store One at 0600undefinedH."</div>
      </div>
      <div class="footer">
      <div class="footer-title">For other concerns please contact the following:</div>Call the office</div>
      </div>
      <div class="copy">
      <div class="void-stamp">CANCELLED</div>
      <div class="hdr">
      <div class="hdr-left">
      <img alt="Eaglewatch" width="44" height="44" class="rounded-full" src="/logo.png">
      <div>
      <div class="hdr-brand">EAGLEWATCH</div>
      <div class="hdr-brand-sub">SECURITY SERVICES</div>
      </div>
      </div>
      <div class="copy-label">Copy for Supervisor</div>
      </div>
      <div class="title">ASSIGNMENT ORDER</div>
      <div class="ctl-line">Control No. AO-2026-0001</div>
      <div class="meta">
      <div class="lbl">Name:</div>
      <div>Dela Cruz, Juan</div>
      <div class="lbl">Guard Code:</div>
      <div>G-100<span style="margin-left: 6px; font-size: 9px; color: rgb(85, 85, 85);">(prev: G-050)</span>
      </div>
      <div class="lbl">Client:</div>
      <div>Client Co</div>
      <div class="lbl">Date Issued:</div>
      <div>October 9, 2026</div>
      <div class="lbl">Detachment:</div>
      <div>Store One</div>
      <div>
      </div>
      <div>
      </div>
      <div class="lbl">Address:</div>
      <div style="grid-column: span 3;">1 Main St, Makati</div>
      </div>
      <div class="rpt-sup">Report to Guard Supervisor: Sup Visor (0999) · Detachment Service Phone: 0917</div>
      <div class="report-hdr">Report On</div>
      <div class="rpt-on">
      <div class="cell">
      <span class="lbl">Date:</span> Friday, October 9, 2026</div>
      <div class="cell">
      <span class="lbl">Time:</span> 0600undefinedH</div>
      </div>
      <div class="sig-row">
      <div class="sig">
      <div class="lbl-top">Prepared By:</div>
      <div class="sig-img-wrap empty">
      </div>
      <div class="name">Prep Are</div>
      <div class="sub">Deployment Officer</div>
      </div>
      <div class="sig">
      <div class="lbl-top">Approved By:</div>
      <div class="sig-img-wrap empty">
      </div>
      <div class="name">App Rove</div>
      <div class="sub">Deployment Manager</div>
      </div>
      <div class="sig">
      <div class="lbl-top">Received By:</div>
      <div class="sig-img-wrap empty">
      </div>
      <div class="name">&nbsp;</div>
      <div class="sub">Client Representative</div>
      </div>
      </div>
      <div class="reminder">
      <div class="title">IMPORTANT REMINDER</div>
      <div>Upon arrival in detachment, sound off by texting 0917-000-0000. This is required.</div>
      <div class="sample">Sample message: "SG Dela Cruz arrived at Store One at 0600undefinedH."</div>
      </div>
      <div class="footer">
      <div class="footer-title">For other concerns please contact the following:</div>Call the office</div>
      </div>
      <div class="ddo">
      <div class="void-stamp">CANCELLED</div>
      <img alt="EAGLEWATCH SECURITY SERVICES" class="ddo-banner" src="/ddo/banner.png">
      <div class="ddo-email">Email: a@b.c</div>
      <div class="ddo-title">DUTY DETAIL ORDER</div>
      <div class="ddo-norow">
      <div class="ddo-no-left">
      <span class="lbl">Duty Order No.</span> DDO-1</div>
      <div class="ddo-date-right">
      <span class="lbl">Date:</span> October 09, 2026</div>
      </div>
      <div class="ddo-sec">
      <span class="lbl">1. Reference:</span> a. DOLE Department Order No. 150-16; b. Republic Act No. 10591, as amended, "Comprehensive Firearms and Ammunitions Regulations Act"; and c. Rule 39 Sections 154-156 of Republic Act No. 11917, "Strengthening the Private Security Industry Services Act".</div>
      <div class="ddo-sec">
      <span class="lbl">2. Purpose of Detail:</span> Post Security Service Duties.</div>
      <div class="ddo-sec">
      <span class="lbl">3. Duration / Inclusive Dates of Detail:</span> Oct 9 to Oct 10.</div>
      <div class="ddo-sec">
      <span class="lbl">4.</span> The following security personnel is/are hereby assigned to render post security service duties in place/s indicated and are hereby issued agency/company/government owned firearms:</div>
      <table>
      <thead>
      <tr>
      <th rowspan="2">No.</th>
      <th rowspan="2">Guard’s Name</th>
      <th rowspan="2">Designation</th>
      <th rowspan="2">Place of Guard’s Duty</th>
      <th rowspan="2">Time of Shift</th>
      <th colspan="4">Firearms Information</th>
      </tr>
      <tr>
      <th>Kind</th>
      <th>Make/Cal</th>
      <th>FAs Serial #</th>
      <th>FAs Lic. Validity</th>
      </tr>
      </thead>
      <tbody>
      <tr>
      <td>1</td>
      <td style="text-align: left;">Dela Cruz, Juan</td>
      <td>SG</td>
      <td>STORE ONE</td>
      <td>Day Shift</td>
      <td>Shotgun</td>
      <td>12ga</td>
      <td>S1</td>
      <td>2027-01-01</td>
      </tr>
      </tbody>
      </table>
      <div class="instr">
      <span class="lbl">5. Specific Instructions:</span>
      <div>a. Shall be issued by the Private Security Agency (PSA), Company Guard Force (CGF), and Government Security Force (GSF) Managers and/or the Security Officers to their posted security personnel while carrying/bearing of firearms;</div>
      <div>b. Shall serve as authority to bear the issued firearms while in the actual performance of guard duties in respective specific guard posts/establishment/compound of the principal/client, and prescribed uniform;</div>
      <div>c. Shall serve as the authority to bear and transport the firearms outside of the respective guard posts and official registered residence of the firearms for routine rotation, repair, new posting, recall of the firearms, and escorting large amount of cash or valuables outside its specified post, within 24 hours only. If it is beyond 24 hours, a permit to transport is required to be issued by FEO;</div>
      <div>d. Shall be valid for thirty (30) days, renewable until termination of the security service contract with the principal/client.</div>
      <div>e. The issued firearms shall be licensed and a copy of this DDO shall be in the actual possession of the posted security personnel. Electronic copy of this DDO may be presented in lieu of the original during any inspections, provided that the original copy is presented when required by an authorized PNP personnel; and</div>
      <div>f. Remarks:</div>
      <div class="remark-quote">“THIS IS NOT AN AUTHORITY TO BEAR FIREARM OUTSIDE THE PREMISES OF THE SPECIFIED POSTS/ESTABLISHMENT OF THE PRINCIPAL NOR SHALL THE FIREARM DESCRIBED HEREIN LEAVE THE POSTS/STATIONS OF THE PRINCIPAL.”</div>
      </div>
      <div class="ddo-sec">
      <span class="lbl">6.</span> For your strict compliance.</div>
      <div class="ddo-sign-row">
      <div class="ddo-sign">
      <div class="sig-img-wrap">
      </div>
      <div class="name">Pres</div>
      <div class="sub">President</div>
      <div class="sopn">(Signature Over Printed Name)</div>
      </div>
      <div class="ddo-sign">
      <div class="sig-img-wrap">
      </div>
      <div class="name">Ops</div>
      <div class="sub">Ops Manager</div>
      <div class="sopn">(Signature Over Printed Name)</div>
      </div>
      <div class="ddo-sign">
      <div class="sig-img-wrap">
      </div>
      <div class="name">Cus</div>
      <div class="sub">Custodian</div>
      <div class="sopn">(Signature Over Printed Name)</div>
      </div>
      <div class="ddo-sign">
      <div class="sig-img-wrap">
      </div>
      <div class="name">Adm</div>
      <div class="sub">Admin Officer</div>
      <div class="sopn">(Signature Over Printed Name)</div>
      </div>
      </div>
      <div class="ddo-pagefoot">Page 1 of 1</div>
      </div>
      </div>"
    `)
  })

  it('?view=1 renders for reading and does NOT open the print dialog', () => {
    h.view = '1'
    const { container } = render(<PrintView {...printProps()} signatureImages={{}} />)
    expect(container.querySelectorAll('.copy')).toHaveLength(2)
    vi.advanceTimersByTime(5000)
    expect(window.print).not.toHaveBeenCalled()
  })
})
