// Printable Wi-Fi QR poster for the EWI office guest network. Guards and
// visitors at the office scan the code with their phone camera to join
// without typing the password. The SSID is a constant below; the password is
// server-only env WIFI_GUEST_PASSWORD (never in the source tree).

import QRCode from 'qrcode'
import { Alert, AlertDescription } from '@/components/ui/alert'
import WifiQrPanel from './WifiQrPanel'

export const metadata = { title: 'WIFI QR' }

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
  if (!password) {
    return (
      <Alert>
        <AlertDescription>The guest Wi-Fi password isn&apos;t set up yet. Ask the system owner to add it.</AlertDescription>
      </Alert>
    )
  }
  const payload = `WIFI:T:${WIFI_AUTH};S:${esc(WIFI_SSID)};P:${esc(password)};;`
  const [svg, pngDataUrl] = await Promise.all([
    QRCode.toString(payload, { type: 'svg', errorCorrectionLevel: 'M', margin: 1 }),
    QRCode.toDataURL(payload, { errorCorrectionLevel: 'M', margin: 2, width: 1024 }),
  ])
  return <WifiQrPanel ssid={WIFI_SSID} password={password} svg={svg} pngDataUrl={pngDataUrl} />
}
