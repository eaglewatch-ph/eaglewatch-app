// Two printable QR posters for the EWI office. The first joins the guest network:
// guards and visitors scan it with their phone camera instead of typing the
// password. The SSID is a constant below; the password is server-only env
// WIFI_GUEST_PASSWORD (never in the source tree). The second opens the
// applicant sign-up page and needs no password.

import QRCode from 'qrcode'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { PageHeading } from '@/components/ui/page-heading'
import SignUpQrPanel from './SignUpQrPanel'
import WifiQrPanel from './WifiQrPanel'

export const metadata = { title: 'Wi-Fi QR code' }

const WIFI_SSID = 'EWI_Guest'
// Router auth is WPA2-Personal; the WIFI: QR payload spells that 'WPA'.
const WIFI_AUTH = 'WPA'

// Escape the characters reserved by the WIFI: payload format.
function esc(v: string) {
  return v.replace(/([\\;,:"])/g, '\\$1')
}

export default async function Page() {
  // The guest password lives only in the server env (WIFI_GUEST_PASSWORD), never in source.
  // An earlier value was committed here, so set the env to a NEW passphrase after changing it
  // on the router: never re-use the old one (it stays readable in the repo history).
  const password = process.env.WIFI_GUEST_PASSWORD?.trim()
  const signUpUrl = `${process.env.NEXT_PUBLIC_APP_URL ?? 'https://ewiapp.eaglewatch.ph'}/apply`
  const payload = password ? `WIFI:T:${WIFI_AUTH};S:${esc(WIFI_SSID)};P:${esc(password)};;` : null
  const [wifiCodes, signUpSvg] = await Promise.all([
    payload
      ? Promise.all([
          QRCode.toString(payload, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 }),
          QRCode.toDataURL(payload, { errorCorrectionLevel: 'M', margin: 2, width: 1024 }),
        ])
      : null,
    QRCode.toString(signUpUrl, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 }),
  ])
  return (
    <>
      <div className="mx-auto max-w-3xl px-6 pt-6">
        <PageHeading title="Wi-Fi QR code" caption="Posters for the EWI office: the guest Wi-Fi, and sign-up for walk-in applicants." />
      </div>
      {password && wifiCodes ? (
        <WifiQrPanel ssid={WIFI_SSID} password={password} svg={wifiCodes[0]} pngDataUrl={wifiCodes[1]} />
      ) : (
        <div className="mx-auto max-w-3xl px-6 pt-6">
          <Alert>
            <AlertDescription>The guest Wi-Fi password isn&apos;t set up yet. Ask the system owner to add it.</AlertDescription>
          </Alert>
        </div>
      )}
      <SignUpQrPanel url={signUpUrl} svg={signUpSvg} />
      {/* Isolation from the app chrome is the shared .print-root rule in app/globals.css. That rule puts the
          document at the top of the first sheet; two posters must instead follow each other, a sheet each.
          The poster whose button was pressed carries data-print-only and prints alone. */}
      <style>{`
        @media print {
          @page { margin: 14mm; }
          body .print-root { position: static !important; margin: 0 auto !important; box-shadow: none !important; break-inside: avoid; }
          .print-root[data-poster='wifi']:not([data-print-only]) { break-after: page; }
          body:has([data-print-only]) .print-root:not([data-print-only]) { display: none !important; }
        }
      `}</style>
    </>
  )
}
